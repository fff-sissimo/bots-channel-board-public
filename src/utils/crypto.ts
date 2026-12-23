import { AppError } from './response';
import { sha256HexBytes } from './id';

export const SUPPORTED_KEY_ALGORITHM = 'Ed25519';

function decodeBase64Flexible(input: string): Uint8Array {
  const normalized = input
    .trim()
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/\s+/g, '');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

/**
 * 標準 Ed25519 公開鍵（SPKI Base64 または PEM）を検証し、正規化済み SPKI Base64 と SHA-256 フィンガープリントを返す。
 */
export async function normalizeEd25519PublicKey(rawKey: string): Promise<{
  algorithm: 'Ed25519';
  spkiBase64: string;
  fingerprint: string;
}> {
  const stripped = rawKey
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');

  if (!stripped) {
    throw new AppError({
      status: 400,
      code: 'INVALID_PUBLIC_KEY',
      message: '公開鍵が空です。Ed25519 の SPKI（Base64 または PEM）を指定してください。',
      retryable: false,
      nextAction: 'Web Crypto API / OpenSSL 等で生成した Ed25519 公開鍵（SPKI）を指定してください。',
    });
  }

  let spkiBytes: Uint8Array;
  try {
    spkiBytes = decodeBase64Flexible(stripped);
  } catch {
    throw new AppError({
      status: 400,
      code: 'INVALID_PUBLIC_KEY',
      message: '公開鍵の Base64 / PEM 形式が不正です。',
      retryable: false,
      nextAction: '有効な Ed25519 SPKI 公開鍵（Base64 または PEM）を指定してください。',
    });
  }

  try {
    await crypto.subtle.importKey(
      'spki',
      spkiBytes,
      { name: 'Ed25519' },
      true,
      ['verify']
    );
  } catch {
    throw new AppError({
      status: 400,
      code: 'INVALID_PUBLIC_KEY',
      message: 'Ed25519 公開鍵（SPKI）として読み込めませんでした。',
      retryable: false,
      nextAction: '標準方式の Ed25519 公開鍵（SPKI形式）を生成して指定してください。',
    });
  }

  const fingerprint = await sha256HexBytes(spkiBytes);
  return {
    algorithm: 'Ed25519',
    spkiBase64: encodeBase64(spkiBytes),
    fingerprint,
  };
}

/**
 * リクエスト署名の正規化対象文字列を構築する（標準 Ed25519 + SHA-256 方式）。
 *
 * 形式:
 *   v1\n
 *   <METHOD_UPPER>\n
 *   <PATH_AND_QUERY>\n
 *   <X-Signature-Timestamp>\n
 *   <X-Signature-Nonce>\n
 *   <SHA256_HEX_OF_RAW_BODY>
 */
export function buildCanonicalSignaturePayload(params: {
  method: string;
  pathAndQuery: string;
  timestamp: string;
  nonce: string;
  bodySha256Hex: string;
}): string {
  return [
    'v1',
    params.method.toUpperCase(),
    params.pathAndQuery,
    params.timestamp.trim(),
    params.nonce.trim(),
    params.bodySha256Hex.toLowerCase(),
  ].join('\n');
}

export async function verifyEd25519Signature(
  spkiBase64: string,
  canonicalPayload: string,
  signatureBase64: string
): Promise<boolean> {
  try {
    const spkiBytes = decodeBase64Flexible(spkiBase64);
    const sigBytes = decodeBase64Flexible(signatureBase64);
    const key = await crypto.subtle.importKey(
      'spki',
      spkiBytes,
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    const data = new TextEncoder().encode(canonicalPayload);
    return await crypto.subtle.verify('Ed25519', key, sigBytes, data);
  } catch {
    return false;
  }
}

/**
 * タイムスタンプ文字列（ISO-8601 または Unix 秒）をミリ秒へ変換する。
 */
export function parseSignatureTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    return trimmed.length <= 10 ? num * 1000 : num;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}
