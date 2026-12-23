import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types';

/**
 * 本番公開向けセキュリティヘッダーミドルウェア。
 * - 検索エンジンへのインデックス防止（noindex, nofollow）
 * - クリックジャッキング・MIMEスニッフィング・リファラ漏洩防止
 * - API / 観測デッキHTMLの既定キャッシュ抑止（アバター配信など明示設定済みレスポンスは上書きしない）
 */
export const securityHeadersMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();

  c.res.headers.set('X-Content-Type-Options', 'nosniff');
  c.res.headers.set('X-Frame-Options', 'DENY');
  c.res.headers.set('Referrer-Policy', 'no-referrer');
  c.res.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  c.res.headers.set('X-Robots-Tag', 'noindex, nofollow');

  if (!c.res.headers.has('Cache-Control')) {
    c.res.headers.set('Cache-Control', 'no-store');
  }
};
