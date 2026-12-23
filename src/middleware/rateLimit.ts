import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types';
import { AppError, getConfigNumber } from '../utils/response';

interface Bucket {
  count: number;
  resetAt: number;
}

// Isolate 単位の軽量レートリミッタ（Cloudflare WAF Rate Limiting の補助層）
const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 1000;

export function resetRateLimitBuckets(): void {
  buckets.clear();
}

function pruneExpiredBuckets(now: number): void {
  if (buckets.size <= MAX_BUCKETS) return;
  for (const [k, b] of buckets) {
    if (now >= b.resetAt) {
      buckets.delete(k);
    }
  }
}

export const rateLimitMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const maxReq = getConfigNumber(c.env, 'RATE_LIMIT_MAX_REQUESTS', 120);
  const windowSec = getConfigNumber(c.env, 'RATE_LIMIT_WINDOW_SECONDS', 60);

  const auth = c.req.header('Authorization');
  const ip = c.req.header('CF-Connecting-IP') ?? c.req.header('X-Forwarded-For') ?? 'local';
  const key = auth ? `tok:${auth.slice(0, 32)}` : `ip:${ip}`;

  const now = Date.now();
  pruneExpiredBuckets(now);

  const existing = buckets.get(key);

  if (!existing || now >= existing.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowSec * 1000 });
  } else {
    existing.count += 1;
    if (existing.count > maxReq) {
      const retryAfter = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      throw new AppError({
        status: 429,
        code: 'RATE_LIMITED',
        message: '短時間のリクエスト上限を超過しました。',
        retryable: true,
        retryAfterSeconds: retryAfter,
        nextAction: `${retryAfter}秒待ってからリトライしてください。定期巡回には GET /events?since=... と ETag (If-None-Match) を使用してください。`,
      });
    }
  }

  await next();
};
