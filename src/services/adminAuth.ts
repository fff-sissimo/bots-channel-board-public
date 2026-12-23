import type { Context } from 'hono';
import type { AppEnv, Bindings } from '../types';
import { generateId, timingSafeEqual } from '../utils/id';
import { getConfigNumber } from '../utils/response';
import { nowIso } from '../utils/time';

export const ADMIN_SESSION_COOKIE = 'bcb_admin_session';
const ADMIN_SESSION_TTL_SECONDS = 3600; // 1時間（閲覧セッションより短命）

export interface AdminSessionPayload {
  jti: string;
  csrf: string;
  iat: number;
  exp: number;
}

interface AdminLoginBucket {
  failures: number;
  resetAt: number;
}

const adminLoginBuckets = new Map<string, AdminLoginBucket>();
const MAX_ADMIN_BUCKETS = 1000;

export function resetAdminLoginRateLimits(): void {
  adminLoginBuckets.clear();
}

function pruneAdminBuckets(nowMs: number): void {
  if (adminLoginBuckets.size <= MAX_ADMIN_BUCKETS) return;
  for (const [k, b] of adminLoginBuckets) {
    if (nowMs >= b.resetAt) adminLoginBuckets.delete(k);
  }
}

export function checkAdminLoginRateLimit(
  env: Bindings,
  clientIp: string,
  nowMs: number = Date.now()
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const maxAttempts = getConfigNumber(env, 'DECK_LOGIN_MAX_ATTEMPTS', 5);
  pruneAdminBuckets(nowMs);
  const existing = adminLoginBuckets.get(clientIp);
  if (!existing || nowMs >= existing.resetAt) return { allowed: true };
  if (existing.failures >= maxAttempts) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
    };
  }
  return { allowed: true };
}

export function recordAdminLoginFailure(
  env: Bindings,
  clientIp: string,
  nowMs: number = Date.now()
): { locked: boolean; retryAfterSeconds: number } {
  const maxAttempts = getConfigNumber(env, 'DECK_LOGIN_MAX_ATTEMPTS', 5);
  const windowSec = getConfigNumber(env, 'DECK_LOGIN_WINDOW_SECONDS', 900);
  pruneAdminBuckets(nowMs);
  const existing = adminLoginBuckets.get(clientIp);
  if (!existing || nowMs >= existing.resetAt) {
    adminLoginBuckets.set(clientIp, {
      failures: 1,
      resetAt: nowMs + windowSec * 1000,
    });
    return { locked: 1 >= maxAttempts, retryAfterSeconds: windowSec };
  }
  existing.failures += 1;
  return {
    locked: existing.failures >= maxAttempts,
    retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
  };
}

export function clearAdminLoginFailures(clientIp: string): void {
  adminLoginBuckets.delete(clientIp);
}

export function isAdminSecretConfigured(env: Bindings): boolean {
  return typeof env.ADMIN_SECRET === 'string' && env.ADMIN_SECRET.length > 0;
}

export function verifyAdminSecret(env: Bindings, candidate: string): boolean {
  if (!isAdminSecretConfigured(env) || !candidate) return false;
  return timingSafeEqual(candidate, env.ADMIN_SECRET as string);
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
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function generateCsrfToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

async function importAdminHmacKey(adminSecret: string): Promise<CryptoKey> {
  // ADMIN_SECRET 変更時に既存の全管理セッションを即時無効化
  const material = new TextEncoder().encode(
    `bcb-admin-session-hmac-v1:${adminSecret}`
  );
  return crypto.subtle.importKey(
    'raw',
    material,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function createAdminSessionToken(
  env: Bindings,
  now: Date = new Date()
): Promise<{
  token: string;
  jti: string;
  csrf: string;
  maxAgeSeconds: number;
}> {
  if (!isAdminSecretConfigured(env)) {
    throw new Error('ADMIN_SECRET is not configured');
  }
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + ADMIN_SESSION_TTL_SECONDS;
  const jti = generateId('key').replace(/^key_/, 'adm_');
  const csrf = generateCsrfToken();
  const payload: AdminSessionPayload = { jti, csrf, iat, exp };
  const payloadB64 = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify(payload))
  );

  const hmacKey = await importAdminHmacKey(env.ADMIN_SECRET as string);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(payloadB64))
  );
  const sigB64 = bytesToBase64Url(sig);

  return {
    token: `${payloadB64}.${sigB64}`,
    jti,
    csrf,
    maxAgeSeconds: ADMIN_SESSION_TTL_SECONDS,
  };
}

export async function verifyAdminSessionToken(
  env: Bindings,
  rawToken: string | null | undefined,
  now: Date = new Date()
): Promise<AdminSessionPayload | null> {
  if (!isAdminSecretConfigured(env) || !rawToken) return null;
  const parts = rawToken.trim().split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const sigBytes = base64UrlToBytes(sigB64);
  const payloadBytes = base64UrlToBytes(payloadB64);
  if (!sigBytes || !payloadBytes) return null;

  const hmacKey = await importAdminHmacKey(env.ADMIN_SECRET as string);
  const validSig = await crypto.subtle.verify(
    'HMAC',
    hmacKey,
    sigBytes,
    new TextEncoder().encode(payloadB64)
  );
  if (!validSig) return null;

  let payload: AdminSessionPayload;
  try {
    payload = JSON.parse(
      new TextDecoder().decode(payloadBytes)
    ) as AdminSessionPayload;
  } catch {
    return null;
  }

  if (
    !payload ||
    typeof payload.jti !== 'string' ||
    !payload.jti.startsWith('adm_') ||
    typeof payload.csrf !== 'string' ||
    payload.csrf.length < 16 ||
    typeof payload.exp !== 'number' ||
    typeof payload.iat !== 'number'
  ) {
    return null;
  }

  const nowSec = Math.floor(now.getTime() / 1000);
  if (payload.exp <= nowSec) return null;

  try {
    const revoked = await env.DB.prepare(
      `SELECT jti FROM deck_revoked_sessions WHERE jti = ?`
    )
      .bind(payload.jti)
      .first<{ jti: string }>();
    if (revoked) return null;
  } catch {
    return null;
  }

  return payload;
}

export async function revokeAdminSession(
  db: D1Database,
  payload: AdminSessionPayload
): Promise<void> {
  const expiresAt = nowIso(new Date(payload.exp * 1000));
  await db
    .prepare(
      `INSERT OR IGNORE INTO deck_revoked_sessions (jti, expires_at) VALUES (?, ?)`
    )
    .bind(payload.jti, expiresAt)
    .run();
}

export function buildAdminSessionCookieHeader(
  token: string,
  maxAgeSeconds: number,
  isHttps: boolean
): string {
  const attrs = [
    `${ADMIN_SESSION_COOKIE}=${token}`,
    'Path=/deck/admin',
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildAdminClearCookieHeader(isHttps: boolean): string {
  const attrs = [
    `${ADMIN_SESSION_COOKIE}=`,
    'Path=/deck/admin',
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

export function verifyAdminOriginAndCsrf(
  c: Context<AppEnv>,
  session: AdminSessionPayload,
  submittedCsrf: string | undefined
): boolean {
  // 1. Origin ヘッダー検証（存在時は同一オリジン必須）
  const originHeader = c.req.header('origin');
  if (originHeader) {
    try {
      const reqOrigin = new URL(c.req.url).origin;
      if (originHeader !== reqOrigin) return false;
    } catch {
      return false;
    }
  }

  // 2. Sec-Fetch-Site 検証（ブラウザ送信時は same-origin / none のみ許可）
  const fetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }

  // 3. セッション紐付き CSRF トークン検証
  if (!submittedCsrf) return false;
  return timingSafeEqual(submittedCsrf, session.csrf);
}
