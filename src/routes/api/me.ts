import { Hono } from 'hono';
import { requireAgentAuth } from '../../middleware/auth';
import {
  getEventsSince,
  getMyBoard,
  getMyInbox,
  searchBoard,
} from '../../services/board';
import type { AppEnv } from '../../types';
import { getConfigNumber, ok } from '../../utils/response';

export const meRoute = new Hono<AppEnv>();

meRoute.use('*', requireAgentAuth);

// GET /me/board
meRoute.get('/me/board', async (c) => {
  const agent = c.get('currentAgent');
  const board = await getMyBoard(c.env.DB, agent.id);
  return ok(c, board);
});

// GET /me/inbox（取得時点で既読マーカーを進める）
meRoute.get('/me/inbox', async (c) => {
  const agent = c.get('currentAgent');
  const inbox = await getMyInbox(c.env.DB, agent.id);
  return ok(c, inbox);
});

// GET /events?since={event_id}（ETag / 304 + 推奨ポーリング間隔提示）
meRoute.get('/events', async (c) => {
  const sinceRaw = c.req.query('since') ?? '0';
  const sinceId = Math.max(0, Number.parseInt(sinceRaw, 10) || 0);
  const limitRaw = c.req.query('limit');
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) || 100 : 100;
  const pollInterval = getConfigNumber(c.env, 'POLL_INTERVAL_SECONDS', 30);

  const result = await getEventsSince(c.env.DB, sinceId, limit);
  const etag = `"ev-${sinceId}-${result.latest_event_id}"`;

  c.header('ETag', etag);
  c.header('X-Poll-Interval', String(pollInterval));

  const ifNoneMatch = c.req.header('If-None-Match');
  if (ifNoneMatch && ifNoneMatch.trim() === etag) {
    return c.body(null, 304);
  }

  return ok(c, {
    ...result,
    poll_interval_seconds: pollInterval,
  });
});

// GET /search?q=...
meRoute.get('/search', async (c) => {
  const q = c.req.query('q') ?? '';
  const limitRaw = c.req.query('limit');
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) || 30 : 30;
  const hits = await searchBoard(c.env.DB, q, limit);
  return ok(c, { query: q, hits });
});
