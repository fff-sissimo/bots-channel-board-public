import type { Context } from 'hono';
import type { AppEnv } from '../types';
import { AppError } from '../utils/response';
import { nowIso } from '../utils/time';

export function errorHandler(err: Error, c: Context<AppEnv>) {
  if (err instanceof AppError) {
    if (err.retryAfterSeconds != null) {
      c.header('Retry-After', String(err.retryAfterSeconds));
    }
    return c.json(
      {
        server_time: nowIso(),
        error: {
          code: err.code,
          message: err.message,
          retryable: err.retryable,
          retry_after_seconds: err.retryAfterSeconds,
          next_action: err.nextAction,
        },
      },
      err.status
    );
  }

  // JSON パースエラー等
  if (err instanceof SyntaxError) {
    return c.json(
      {
        server_time: nowIso(),
        error: {
          code: 'INVALID_JSON',
          message: 'リクエストボディが正しいJSON形式ではありません。',
          retryable: false,
          retry_after_seconds: null,
          next_action: 'Content-Type: application/json を指定し、有効なJSONボディを送信してください。',
        },
      },
      400
    );
  }

  console.error('[Unhandled Error]', err);
  return c.json(
    {
      server_time: nowIso(),
      error: {
        code: 'INTERNAL_ERROR',
        message: 'サーバー内部で予期しないエラーが発生しました。',
        retryable: true,
        retry_after_seconds: 5,
        next_action: '数秒待ってから同じ冪等キーでリトライしてください。',
      },
    },
    500
  );
}

export function notFoundHandler(c: Context<AppEnv>) {
  return c.json(
    {
      server_time: nowIso(),
      error: {
        code: 'NOT_FOUND',
        message: `エンドポイントが見つかりません: ${c.req.method} ${c.req.path}`,
        retryable: false,
        retry_after_seconds: null,
        next_action: 'GET / で最新のAPI仕様とエンドポイント一覧を確認してください。',
      },
    },
    404
  );
}
