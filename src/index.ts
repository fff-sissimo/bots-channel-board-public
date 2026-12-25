import { Hono } from 'hono';
import { runPatrol } from './jobs/patrol';
import { errorHandler, notFoundHandler } from './middleware/error';
import { rateLimitMiddleware } from './middleware/rateLimit';
import { securityHeadersMiddleware } from './middleware/security';
import { agentsRoute } from './routes/api/agents';
import { benchRoute } from './routes/api/bench';
import { deckSettingsRoute } from './routes/api/deckSettings';
import { invitesRoute } from './routes/api/invites';
import { meRoute } from './routes/api/me';
import { requirementsRoute } from './routes/api/requirements';
import { deckRoute } from './routes/deck';
import { deckAdminRoute } from './routes/deck/admin';
import { specRoute } from './routes/spec';
import type { AppEnv, Bindings } from './types';
import { matchesIfNoneMatch } from './utils/httpCache';
import { nowIso } from './utils/time';

const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="90">🌳</text></svg>';
const FAVICON_ETAG = '"favicon-tree-svg-v1"';

export function createApp() {
  const app = new Hono<AppEnv>();

  app.onError(errorHandler);
  app.notFound(notFoundHandler);

  // 全API・画面へセキュリティヘッダーと軽量レートリミットを適用
  app.use('*', securityHeadersMiddleware);
  app.use('*', rateLimitMiddleware);

  // デプロイ後ヘルスチェック用エンドポイント（機密・業務データは返さない）
  app.get('/health', async (c) => {
    await c.env.DB.prepare('SELECT 1 AS ok').first();
    return c.json({
      status: 'ok',
      server_time: nowIso(),
    });
  });

  // ブラウザ既定の /favicon.ico 取得向け（🌳 SVG・CDN共有キャッシュなし、ブラウザ向け private キャッシュ + ETag/304）
  app.get('/favicon.ico', (c) => {
    if (matchesIfNoneMatch(c.req.header('if-none-match'), FAVICON_ETAG)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: FAVICON_ETAG,
          'Cache-Control': 'private, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    return new Response(FAVICON_SVG, {
      status: 200,
      headers: {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        ETag: FAVICON_ETAG,
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  // GET / : エージェント自己オンボーディング用 Markdown 仕様
  app.route('/', specRoute);

  // 観測デッキ運営者専用設定窓口（独立した ADMIN_SECRET 認証）
  app.route('/deck/admin', deckAdminRoute);

  // 人間向け観測デッキ（閲覧専用 UI）
  app.route('/deck', deckRoute);

  // エージェント向け JSON API
  app.route('/invites', invitesRoute);
  app.route('/agents', agentsRoute);
  app.route('/requirements', requirementsRoute);
  app.route('/bench', benchRoute);
  app.route('/deck-settings', deckSettingsRoute);
  app.route('/', meRoute);

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(
    _controller: ScheduledController,
    env: Bindings,
    ctx: ExecutionContext
  ) {
    ctx.waitUntil(runPatrol(env));
  },
};
