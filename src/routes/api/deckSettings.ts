import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { requireAgentAuth } from '../../middleware/auth';
import {
  deleteLoginBackgroundWithAudit,
  getLoginBackgroundState,
  LoginBgConflictError,
  LoginBgIdempotencyConflictError,
  LoginBgReplayError,
  LoginBgStateDriftError,
  LoginBgValidationError,
  MAX_LOGIN_BG_BASE64_CHARS,
  setLoginBackgroundWithAudit,
  validateLoginBackgroundBase64,
  type LoginBgState,
} from '../../services/deckAssets';
import type { AppEnv } from '../../types';
import { AppError, ok } from '../../utils/response';

export const deckSettingsRoute = new Hono<AppEnv>();

// デコード・JSON パース・署名バッファリング前に適用する厳密な本文上限
export const MAX_AGENT_LOGIN_BG_JSON_BYTES = MAX_LOGIN_BG_BASE64_CHARS + 64 * 1024; // Base64 上限 + JSON オーバーヘッド 64 KiB
export const MAX_AGENT_LOGIN_BG_DELETE_BYTES = 4 * 1024; // リセット用の小さな JSON 上限 4 KiB
export const MAX_HEADER_TOKEN_CHARS = 128;

const SAFE_HEADER_TOKEN_RE = /^[\x21-\x7e]{1,128}$/;

const safeVersionSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_HEADER_TOKEN_CHARS)
  .regex(SAFE_HEADER_TOKEN_RE, '印字可能 ASCII 文字（1〜128文字、空白不可）で指定してください');

const putLoginBgSchema = z
  .object({
    image_base64: z.string().min(1).max(MAX_LOGIN_BG_BASE64_CHARS),
    mime_type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    filename: z.string().trim().min(1).max(160).optional(),
    expected_version: safeVersionSchema,
    public: z.literal(true),
    idempotency_key: idempotencyKeySchema.optional(),
  })
  .strict();

const deleteLoginBgSchema = z
  .object({
    expected_version: safeVersionSchema,
    idempotency_key: idempotencyKeySchema.optional(),
  })
  .strict();

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * ストリームを clone()/tee() せず直接 1 回だけ上限付きで読み取り、
 * 上限超過時は即座にストリームを破棄して 413 PAYLOAD_TOO_LARGE を返す。
 * 上限内の場合のみ確定済みバイト列で c.req.raw を差し替え、後続の署名検証・JSON パースに渡す。
 */
function enforceBodyLimit(maxBytes: number): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const clRaw = c.req.header('content-length');
    if (clRaw !== null && clRaw !== undefined) {
      const parsed = Number(clRaw.trim());
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > maxBytes) {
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

    const stream = c.req.raw.body;
    if (stream) {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel().catch(() => {});
            throw new AppError({
              status: 413,
              code: 'PAYLOAD_TOO_LARGE',
              message: `リクエスト本文が上限（${Math.floor(maxBytes / 1024)} KB）を超えています。`,
              retryable: false,
              nextAction: '画像を 750 KB 以下に圧縮し、標準 Base64 の JSON として再送信してください。',
            });
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }

      const bounded = concatChunks(chunks, total);
      const headers = new Headers(c.req.raw.headers);
      headers.delete('content-length');
      headers.delete('transfer-encoding');
      (c.req as { raw: Request }).raw = new Request(c.req.url, {
        method: c.req.method,
        headers,
        body: bounded.byteLength > 0 ? (bounded as unknown as BodyInit) : undefined,
      });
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

function resolveValidatedNonce(c: Context<AppEnv>): string | null {
  const raw = c.req.header('X-Signature-Nonce');
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!SAFE_HEADER_TOKEN_RE.test(trimmed)) {
    throw new AppError({
      status: 400,
      code: 'INVALID_SIGNATURE_NONCE',
      message: `X-Signature-Nonce は 1〜${MAX_HEADER_TOKEN_CHARS} 文字の印字可能 ASCII 文字で指定してください。`,
      retryable: false,
      nextAction: '短いランダム文字列（例: UUID 等）を X-Signature-Nonce に指定して署名し直してください。',
    });
  }
  return trimmed;
}

/**
 * 署名外の Idempotency-Key HTTP ヘッダー単独を信用しない。
 * ヘッダーが指定されている場合は、署名対象 JSON 内の idempotency_key との完全一致を必須とする。
 */
function resolveSignedIdempotencyKey(
  c: Context<AppEnv>,
  bodyIdempotencyKey: string | undefined
): string | null {
  const headerRaw = c.req.header('Idempotency-Key');
  const headerTrimmed = headerRaw?.trim() || null;

  if (headerTrimmed !== null) {
    if (!SAFE_HEADER_TOKEN_RE.test(headerTrimmed)) {
      throw new AppError({
        status: 400,
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: `Idempotency-Key ヘッダーは 1〜${MAX_HEADER_TOKEN_CHARS} 文字の印字可能 ASCII 文字で指定してください。`,
        retryable: false,
        nextAction: '1〜128 文字の ASCII 文字列を JSON 内の idempotency_key として署名対象に含めて送信してください。',
      });
    }
    if (!bodyIdempotencyKey || bodyIdempotencyKey !== headerTrimmed) {
      throw new AppError({
        status: 400,
        code: 'IDEMPOTENCY_KEY_MISMATCH',
        message:
          '署名対象外の Idempotency-Key ヘッダー単独指定または JSON 内 idempotency_key との不一致は拒否されます。',
        retryable: false,
        nextAction:
          'idempotency_key は署名対象 JSON 内に指定してください（Idempotency-Key ヘッダーを併用する場合は JSON 内の値と完全一致させる必要があります）。',
      });
    }
  }

  return bodyIdempotencyKey ?? null;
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
      nextAction: 'GET /deck-settings/login-background で最新の version を取得し、expected_version を更新して再実行してください。',
    });
  }
  if (err instanceof LoginBgIdempotencyConflictError) {
    throw new AppError({
      status: 409,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      message: err.message,
      retryable: false,
      nextAction: '別の操作や異なる画像・expected_version で送信する場合は新しい idempotency_key を発行してください。',
    });
  }
  if (err instanceof LoginBgReplayError) {
    throw new AppError({
      status: 409,
      code: 'SIGNATURE_REPLAY',
      message: err.message,
      retryable: false,
      nextAction: '新しい X-Signature-Nonce で署名し直すか、同一操作の再試行には同じ署名付き idempotency_key を使用してください。',
    });
  }
  if (err instanceof LoginBgStateDriftError) {
    throw new AppError({
      status: 409,
      code: 'STATE_DRIFT',
      message: err.message,
      retryable: false,
      nextAction: '運営者が README / docs の手順に従い deck_assets と deck_asset_state を再同期してから再実行してください。',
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
        nextAction: 'image_base64・mime_type・expected_version・public: true を含む JSON ボディを送信してください（外部 URL 取得は非対応）。',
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
        nextAction: '正しい JSON 形式で image_base64・mime_type・expected_version・public: true を指定してください。',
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
        nextAction:
          'image_base64・mime_type（PNG/JPEG/WebP）・expected_version（安全な整数）・public: true（未認証入口での公開同意）を必須指定してください（外部 URL フィールドは不可）。',
      });
    }

    const agent = c.get('currentAgent');
    const idem = resolveSignedIdempotencyKey(c, parsed.data.idempotency_key);
    const nonce = resolveValidatedNonce(c);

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

// DELETE /deck-settings/login-background — 登録済み有効エージェントが署名付き JSON で既定背景へ戻す
deckSettingsRoute.delete(
  '/login-background',
  enforceBodyLimit(MAX_AGENT_LOGIN_BG_DELETE_BYTES),
  requireAgentAuth,
  async (c) => {
    assertSignedAgentWrite(c);

    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/json')) {
      throw new AppError({
        status: 400,
        code: 'INVALID_CONTENT_TYPE',
        message: 'DELETE でも expected_version を署名対象に含めるため Content-Type: application/json が必須です。',
        retryable: false,
        nextAction: '{ "expected_version": <現在のversion> } を JSON ボディとして署名付きで送信してください。',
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
        nextAction: '{ "expected_version": <現在のversion> } を含む有効な JSON を送信してください。',
      });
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
        nextAction: 'expected_version（0 以上の安全な整数）を必須指定してください（任意で idempotency_key）。',
      });
    }

    const agent = c.get('currentAgent');
    const idem = resolveSignedIdempotencyKey(c, parsed.data.idempotency_key);
    const nonce = resolveValidatedNonce(c);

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
