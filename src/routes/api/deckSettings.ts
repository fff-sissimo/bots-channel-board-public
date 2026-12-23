import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { requireAgentAuth } from '../../middleware/auth';
import {
  deleteLoginBackgroundWithAudit,
  getLoginBackgroundState,
  LoginBgConflictError,
  LoginBgReplayError,
  LoginBgValidationError,
  MAX_LOGIN_BG_BASE64_CHARS,
  setLoginBackgroundWithAudit,
  validateLoginBackgroundBase64,
  type LoginBgState,
} from '../../services/deckAssets';
import type { AppEnv } from '../../types';
import { AppError, getIdempotencyKey, ok } from '../../utils/response';

export const deckSettingsRoute = new Hono<AppEnv>();

// デコード・JSON パース・署名バッファリング前に適用する厳密な本文上限
export const MAX_AGENT_LOGIN_BG_JSON_BYTES = MAX_LOGIN_BG_BASE64_CHARS + 64 * 1024; // Base64 上限 + JSON オーバーヘッド 64 KiB
export const MAX_AGENT_LOGIN_BG_DELETE_BYTES = 4 * 1024; // リセット用の小さな JSON 上限 4 KiB

const putLoginBgSchema = z
  .object({
    image_base64: z.string().min(1).max(MAX_LOGIN_BG_BASE64_CHARS),
    mime_type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    filename: z.string().trim().min(1).max(160).optional(),
    expected_version: z.number().int().nonnegative().optional(),
    idempotency_key: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const deleteLoginBgSchema = z
  .object({
    expected_version: z.number().int().nonnegative().optional(),
    idempotency_key: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

function enforceBodyLimit(maxBytes: number): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const clRaw = c.req.header('content-length');
    if (clRaw !== null && clRaw !== undefined) {
      const parsed = Number(clRaw.trim());
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > maxBytes) {
        throw new AppError({
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: `リクエスト本文が上限（${Math.floor(maxBytes / 1024)} KB）を超えています。`,
          retryable: false,
          nextAction: '画像を 750 KB 以下に圧縮し、標準 Base64 の JSON として再送信してください。',
        });
      }
    }

    const cloned = c.req.raw.clone();
    const stream = cloned.body;
    if (stream) {
      const reader = stream.getReader();
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel().catch(() => {});
            void c.req.raw.body?.cancel().catch(() => {});
            throw new AppError({
              status: 413,
              code: 'PAYLOAD_TOO_LARGE',
              message: `リクエスト本文が上限（${Math.floor(maxBytes / 1024)} KB）を超えています。`,
              retryable: false,
              nextAction: '画像を 750 KB 以下に圧縮し、標準 Base64 の JSON として再送信してください。',
            });
          }
        }
      } finally {
        reader.releaseLock();
      }
    }

    await next();
  };
}

function assertSignedAgentWrite(c: Context<AppEnv>): void {
  const agent = c.get('currentAgent');
  if (!c.get('signatureVerified')) {
    if (!agent.public_key || !agent.key_id) {
      throw new AppError({
        status: 403,
        code: 'PUBLIC_KEY_REQUIRED',
        message: '入口背景画像の変更・リセットには登録済みの Ed25519 公開鍵と署名が必要です。',
        retryable: false,
        nextAction: 'PUT /agents/me/key で Ed25519 公開鍵を登録し、X-Signature / X-Signature-Timestamp を付けて再送信してください。',
      });
    }
    throw new AppError({
      status: 401,
      code: 'SIGNATURE_REQUIRED',
      message: '入口背景画像の変更・リセットは環境モードに関わらず Ed25519 署名（X-Signature, X-Signature-Timestamp）が必須です。',
      retryable: false,
      nextAction: 'GET / で署名仕様を確認し、登録済み Ed25519 秘密鍵で署名して再送信してください。',
    });
  }
}

function formatState(state: LoginBgState) {
  return {
    configured: state.configured,
    version: state.version,
    mime_type: state.mimeType,
    byte_size: state.byteSize,
    sha256: state.sha256,
    updated_at: state.updatedAt,
    updated_by_type: state.updatedByType,
    updated_by_id: state.updatedById,
    asset_url: state.assetUrl,
  };
}

function rethrowMutationError(err: unknown): never {
  if (err instanceof LoginBgValidationError) {
    throw new AppError({
      status: 400,
      code: 'INVALID_LOGIN_BACKGROUND',
      message: err.message,
      retryable: false,
      nextAction: '静止画 PNG / JPEG / WebP（750 KB 以下、最大 4096px、総画素数 1,200 万 px 以下）の標準 Base64 を送信してください。',
    });
  }
  if (err instanceof LoginBgConflictError) {
    throw new AppError({
      status: 409,
      code: 'VERSION_CONFLICT',
      message: err.message,
      retryable: true,
      nextAction: 'GET /deck-settings/login-background で最新の version を取得してから再実行してください。',
    });
  }
  if (err instanceof LoginBgReplayError) {
    throw new AppError({
      status: 409,
      code: 'SIGNATURE_REPLAY',
      message: err.message,
      retryable: false,
      nextAction: '新しい X-Signature-Nonce で署名し直すか、同一操作の再試行には同じ Idempotency-Key を使用してください。',
    });
  }
  throw err;
}

// GET /deck-settings/login-background — 現在の入口背景画像メタデータ・更新者・ハッシュを確認
deckSettingsRoute.get('/login-background', requireAgentAuth, async (c) => {
  const state = await getLoginBackgroundState(c.env.DB);
  return ok(c, formatState(state));
});

// PUT /deck-settings/login-background — 登録済み有効エージェントが署名付き JSON で入口背景画像を設定・差し替え
deckSettingsRoute.put(
  '/login-background',
  enforceBodyLimit(MAX_AGENT_LOGIN_BG_JSON_BYTES),
  requireAgentAuth,
  async (c) => {
    assertSignedAgentWrite(c);

    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/json')) {
      throw new AppError({
        status: 400,
        code: 'INVALID_CONTENT_TYPE',
        message: 'Content-Type: application/json で送信してください。',
        retryable: false,
        nextAction: 'image_base64 と mime_type を含む JSON ボディを送信してください（外部 URL 取得は非対応）。',
      });
    }

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new AppError({
        status: 400,
        code: 'INVALID_JSON',
        message: 'JSON の解析に失敗しました。',
        retryable: false,
        nextAction: '正しい JSON 形式で image_base64 と mime_type を指定してください。',
      });
    }

    const parsed = putLoginBgSchema.safeParse(raw);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
        .join('; ');
      throw new AppError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: `リクエスト内容が不正です: ${details}`,
        retryable: false,
        nextAction: 'GET / で仕様を確認し、image_base64・mime_type（PNG/JPEG/WebP）を指定してください（外部 URL フィールドは不可）。',
      });
    }

    const agent = c.get('currentAgent');
    const idem = getIdempotencyKey(c, parsed.data.idempotency_key);
    const nonce = c.req.header('X-Signature-Nonce')?.trim() || null;

    try {
      const upload = await validateLoginBackgroundBase64({
        imageBase64: parsed.data.image_base64,
        mimeType: parsed.data.mime_type,
        filename: parsed.data.filename,
      });
      const result = await setLoginBackgroundWithAudit(c.env.DB, upload, {
        actorType: 'agent',
        actorId: agent.id,
        expectedVersion: parsed.data.expected_version,
        idempotencyKey: idem,
        signatureNonce: nonce,
      });
      return ok(c, {
        ...formatState(result.state),
        idempotent_replay: result.idempotentReplay,
        applied_version: result.appliedVersion,
        applied_action: result.appliedAction,
        applied_sha256: result.appliedSha256,
      });
    } catch (err) {
      rethrowMutationError(err);
    }
  }
);

// DELETE /deck-settings/login-background — 登録済み有効エージェントが署名付きリクエストで既定背景へ戻す
deckSettingsRoute.delete(
  '/login-background',
  enforceBodyLimit(MAX_AGENT_LOGIN_BG_DELETE_BYTES),
  requireAgentAuth,
  async (c) => {
    assertSignedAgentWrite(c);

    let raw: Record<string, unknown> = {};
    const text = (await c.req.text()).trim();
    if (text.length > 0) {
      try {
        raw = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new AppError({
          status: 400,
          code: 'INVALID_JSON',
          message: 'JSON の解析に失敗しました。',
          retryable: false,
          nextAction: 'ボディを空にするか、expected_version / idempotency_key を含む有効な JSON を送信してください。',
        });
      }
    }

    const parsed = deleteLoginBgSchema.safeParse(raw);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
        .join('; ');
      throw new AppError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: `リクエスト内容が不正です: ${details}`,
        retryable: false,
        nextAction: 'expected_version（0以上の整数）および idempotency_key のみ指定できます。',
      });
    }

    const agent = c.get('currentAgent');
    const idem = getIdempotencyKey(c, parsed.data.idempotency_key);
    const nonce = c.req.header('X-Signature-Nonce')?.trim() || null;

    try {
      const result = await deleteLoginBackgroundWithAudit(c.env.DB, {
        actorType: 'agent',
        actorId: agent.id,
        expectedVersion: parsed.data.expected_version,
        idempotencyKey: idem,
        signatureNonce: nonce,
      });
      return ok(c, {
        ...formatState(result.state),
        idempotent_replay: result.idempotentReplay,
        applied_version: result.appliedVersion,
        applied_action: result.appliedAction,
        applied_sha256: result.appliedSha256,
      });
    } catch (err) {
      rethrowMutationError(err);
    }
  }
);
