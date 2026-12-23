import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppEnv, Bindings } from '../types';
import { nowIso } from './time';

export interface AppErrorOptions {
  status: ContentfulStatusCode;
  code: string;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number | null;
  nextAction: string;
}

export class AppError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | null;
  readonly nextAction: string;

  constructor(opts: AppErrorOptions) {
    super(opts.message);
    this.name = 'AppError';
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
    this.nextAction = opts.nextAction;
  }
}

export function ok<T>(
  c: Context<AppEnv>,
  data: T,
  status: ContentfulStatusCode = 200
) {
  return c.json(
    {
      server_time: nowIso(),
      data,
    },
    status
  );
}

export function getConfigNumber(
  env: Bindings,
  key: keyof Bindings,
  fallback: number
): number {
  const raw = env[key];
  if (typeof raw !== 'string') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getIdempotencyKey(c: Context<AppEnv>, bodyKey?: string): string | null {
  const header = c.req.header('Idempotency-Key') ?? c.req.header('idempotency-key');
  const key = (header ?? bodyKey ?? '').trim();
  return key.length > 0 ? key.slice(0, 128) : null;
}
