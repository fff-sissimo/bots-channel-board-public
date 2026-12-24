export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
export const LEGACY_NUMERIC_VERSION_PATTERN = /^\d{1,20}$/;

function stripWeakPrefix(etag: string): string {
  const trimmed = etag.trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/')
    ? trimmed.slice(2).trim()
    : trimmed;
}

/**
 * RFC 9110 に準拠した If-None-Match の弱比較判定。
 * 複数の ETag（カンマ区切り）・W/ プレフィックス・ワイルドカード "*" に対応。
 */
export function matchesIfNoneMatch(
  headerValue: string | null | undefined,
  currentEtag: string
): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const target = stripWeakPrefix(currentEtag);
  for (const part of trimmed.split(',')) {
    const candidate = stripWeakPrefix(part);
    if (candidate === target) {
      return true;
    }
  }
  return false;
}

export interface AuthenticatedImageAsset {
  mimeType: string;
  bytes: Uint8Array;
  sha256: string;
}

/**
 * 認証必須の非公開画像（アバター等）向けレスポンス生成。
 * - 呼び出し前に必ず認証ミドルウェアを通過していること（未認証時は本関数に到達せず 401 + no-store）。
 * - Cache-Control: private, no-cache + ETag + Vary により、毎回オリジンで認証を再検証しつつ、
 *   同一画像なら 304 Not Modified（0 バイト転送）でブラウザキャッシュを再利用する。
 * - CDN / 共有キャッシュや認証を省略する immutable 長期キャッシュは一切使わない。
 * - ?v=<64桁SHA-256> が現行ハッシュと不一致、または不正な ?v=、または画像削除済みの場合は
 *   404 + private, no-store を返し、旧URLに新画像を返さない・304 を返さない。
 */
export function buildAuthenticatedImageResponse(
  req: Request,
  image: AuthenticatedImageAsset | null,
  varyHeader: 'Cookie' | 'Authorization'
): Response {
  const reqUrl = new URL(req.url);
  const hasVParam = reqUrl.searchParams.has('v');
  const allV = hasVParam ? reqUrl.searchParams.getAll('v') : [];
  const rawV = allV.length === 1 ? allV[0] : null;

  if (hasVParam) {
    const isValidHash = rawV !== null && SHA256_HEX_PATTERN.test(rawV);
    const isValidLegacy = rawV !== null && LEGACY_NUMERIC_VERSION_PATTERN.test(rawV);
    if (allV.length !== 1 || (!isValidHash && !isValidLegacy)) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
  }

  if (!image) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const currentHash = image.sha256.trim().toLowerCase();
  if (hasVParam && rawV !== null && SHA256_HEX_PATTERN.test(rawV)) {
    if (rawV !== currentHash) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
  }

  const etag = `"${currentHash}"`;
  if (matchesIfNoneMatch(req.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'private, no-cache',
        Vary: varyHeader,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  return new Response(new Uint8Array(image.bytes), {
    status: 200,
    headers: {
      'Content-Type': image.mimeType,
      ETag: etag,
      'Cache-Control': 'private, no-cache',
      Vary: varyHeader,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
}
