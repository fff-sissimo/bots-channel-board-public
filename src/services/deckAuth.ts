import type { Bindings } from '../types';
import { generateId, timingSafeEqual } from '../utils/id';
import { getConfigNumber } from '../utils/response';
import { nowIso } from '../utils/time';

export const DECK_SESSION_COOKIE = 'bcb_deck_session';

interface DeckSessionPayload {
  jti: string;
  iat: number; // unix seconds
  exp: number; // unix seconds
}

interface LoginAttemptBucket {
  failures: number;
  resetAt: number;
}

const loginBuckets = new Map<string, LoginAttemptBucket>();
const MAX_LOGIN_BUCKETS = 1000;

export function resetDeckLoginRateLimits(): void {
  loginBuckets.clear();
}

function pruneLoginBuckets(nowMs: number): void {
  if (loginBuckets.size <= MAX_LOGIN_BUCKETS) return;
  for (const [k, b] of loginBuckets) {
    if (nowMs >= b.resetAt) {
      loginBuckets.delete(k);
    }
  }
}

export function checkDeckLoginRateLimit(
  env: Bindings,
  clientIp: string,
  nowMs: number = Date.now()
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const maxAttempts = getConfigNumber(env, 'DECK_LOGIN_MAX_ATTEMPTS', 5);
  pruneLoginBuckets(nowMs);
  const existing = loginBuckets.get(clientIp);
  if (!existing || nowMs >= existing.resetAt) {
    return { allowed: true };
  }
  if (existing.failures >= maxAttempts) {
    const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  return { allowed: true };
}

export function recordDeckLoginFailure(
  env: Bindings,
  clientIp: string,
  nowMs: number = Date.now()
): { locked: boolean; retryAfterSeconds: number } {
  const maxAttempts = getConfigNumber(env, 'DECK_LOGIN_MAX_ATTEMPTS', 5);
  const windowSec = getConfigNumber(env, 'DECK_LOGIN_WINDOW_SECONDS', 900);
  pruneLoginBuckets(nowMs);
  const existing = loginBuckets.get(clientIp);
  if (!existing || nowMs >= existing.resetAt) {
    const resetAt = nowMs + windowSec * 1000;
    loginBuckets.set(clientIp, { failures: 1, resetAt });
    return { locked: 1 >= maxAttempts, retryAfterSeconds: windowSec };
  }
  existing.failures += 1;
  const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
  return { locked: existing.failures >= maxAttempts, retryAfterSeconds };
}

export function clearDeckLoginFailures(clientIp: string): void {
  loginBuckets.delete(clientIp);
}

export function isDeckAuthDisabled(env: Bindings): boolean {
  return env.DECK_AUTH_MODE === 'disabled';
}

export function isDeckPassphraseConfigured(env: Bindings): boolean {
  return typeof env.DECK_PASSPHRASE === 'string' && env.DECK_PASSPHRASE.length > 0;
}

export function verifyDeckPassphrase(env: Bindings, candidate: string): boolean {
  if (!isDeckPassphraseConfigured(env)) return false;
  return timingSafeEqual(candidate, env.DECK_PASSPHRASE as string);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const bin = atob(normalized + '='.repeat(padLen));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importDeckHmacKey(passphrase: string): Promise<CryptoKey> {
  // 合言葉そのものを鍵導出元に含めるため、合言葉変更時に既存の全セッションが即時無効化される
  const material = new TextEncoder().encode(`bcb-deck-session-hmac-v1:${passphrase}`);
  return crypto.subtle.importKey(
    'raw',
    material,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function createDeckSessionToken(
  env: Bindings,
  now: Date = new Date()
): Promise<{ token: string; jti: string; maxAgeSeconds: number; expiresAt: string }> {
  if (!isDeckPassphraseConfigured(env)) {
    throw new Error('DECK_PASSPHRASE is not configured');
  }
  const ttl = getConfigNumber(env, 'DECK_SESSION_TTL_SECONDS', 43200);
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + ttl;
  const jti = generateId('key').replace(/^key_/, 'dks_');
  const payload: DeckSessionPayload = { jti, iat, exp };
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));

  const hmacKey = await importDeckHmacKey(env.DECK_PASSPHRASE as string);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(payloadB64))
  );
  const sigB64 = bytesToBase64Url(sig);

  return {
    token: `${payloadB64}.${sigB64}`,
    jti,
    maxAgeSeconds: ttl,
    expiresAt: nowIso(new Date(exp * 1000)),
  };
}

export async function verifyDeckSessionToken(
  env: Bindings,
  rawToken: string | null | undefined,
  now: Date = new Date()
): Promise<DeckSessionPayload | null> {
  if (!isDeckPassphraseConfigured(env) || !rawToken) return null;
  const parts = rawToken.trim().split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const sigBytes = base64UrlToBytes(sigB64);
  const payloadBytes = base64UrlToBytes(payloadB64);
  if (!sigBytes || !payloadBytes) return null;

  const hmacKey = await importDeckHmacKey(env.DECK_PASSPHRASE as string);
  const validSig = await crypto.subtle.verify(
    'HMAC',
    hmacKey,
    sigBytes,
    new TextEncoder().encode(payloadB64)
  );
  if (!validSig) return null;

  let payload: DeckSessionPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as DeckSessionPayload;
  } catch {
    return null;
  }

  if (
    !payload ||
    typeof payload.jti !== 'string' ||
    typeof payload.exp !== 'number' ||
    typeof payload.iat !== 'number'
  ) {
    return null;
  }

  const nowSec = Math.floor(now.getTime() / 1000);
  if (payload.exp <= nowSec) return null;

  // ログアウト済みセッションのサーバー側失効チェック
  try {
    const revoked = await env.DB.prepare(
      `SELECT jti FROM deck_revoked_sessions WHERE jti = ?`
    )
      .bind(payload.jti)
      .first<{ jti: string }>();
    if (revoked) return null;
  } catch {
    // 失効テーブル参照失敗時は安全側（未認証）に倒す
    return null;
  }

  return payload;
}

export async function revokeDeckSession(
  db: D1Database,
  payload: DeckSessionPayload
): Promise<void> {
  const expiresAt = nowIso(new Date(payload.exp * 1000));
  await db
    .prepare(
      `INSERT OR IGNORE INTO deck_revoked_sessions (jti, expires_at) VALUES (?, ?)`
    )
    .bind(payload.jti, expiresAt)
    .run();
}

export function extractCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

export function buildDeckSessionCookieHeader(
  token: string,
  maxAgeSeconds: number,
  isHttps: boolean
): string {
  const attrs = [
    `${DECK_SESSION_COOKIE}=${token}`,
    'Path=/deck',
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildDeckClearCookieHeader(isHttps: boolean): string {
  const attrs = [
    `${DECK_SESSION_COOKIE}=`,
    'Path=/deck',
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}
