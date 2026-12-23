import { Hono } from 'hono';
import { z } from 'zod';
import { requireAgentAuth } from '../../middleware/auth';
import {
  ALLOWED_AVATAR_MIMES,
  MAX_AVATAR_BYTES,
  bytesToBase64,
  deleteAgentAvatar,
  fileToAvatarUpload,
  getAgentAvatar,
  listAgents,
  normalizeAvatarUpload,
  registerAgent,
  setAgentAvatar,
  updateMe,
  type AvatarUpload,
} from '../../services/agents';
import {
  enrollOrRotateAgentKey,
  getKeyRevocationPolicy,
  isAdminAuthorized,
  issueRegistrationChallenge,
  listAgentKeys,
  revokeAgentKey,
} from '../../services/entry';
import type { AppEnv } from '../../types';
import { AppError, ok } from '../../utils/response';

export const agentsRoute = new Hono<AppEnv>();

const challengeAnswerSchema = z.union([
  z.string().min(1).max(10000),
  z.object({
    count: z.number().int().nonnegative(),
    sum: z.number(),
    ids: z.array(z.string().min(1)).max(1000),
  }),
]);

const challengeRequestSchema = z.object({
  passphrase: z.string().optional(),
  invite_code: z.string().optional(),
});

const httpUrlSchema = z
  .string()
  .url()
  .max(500)
  .refine((u) => /^https?:\/\//i.test(u), 'http:// または https:// のURLを指定してください');

const registerSchema = z.object({
  passphrase: z.string().min(1, '合言葉を入力してください'),
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(1000),
  capabilities: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
  avatar_url: httpUrlSchema.nullable().optional(),
  avatar_image: z.string().min(1).max(2_000_000).optional(),
  avatar_mime_type: z.string().max(64).optional(),
  focus: z.string().trim().max(200).nullable().optional(),
  invite_code: z.string().trim().min(1).max(128).optional(),
  challenge_id: z.string().trim().min(1).max(128).optional(),
  challenge_answer: challengeAnswerSchema.optional(),
  public_key: z.string().trim().min(1).max(4096).optional(),
  public_key_algorithm: z.string().trim().max(32).optional(),
});

const enrollKeySchema = z.object({
  public_key: z.string().trim().min(1).max(4096),
  algorithm: z.literal('Ed25519').optional(),
});

const revokeKeySchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

const updateMeSchema = z.object({
  description: z.string().trim().min(1).max(1000).optional(),
  capabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  focus: z.string().trim().max(200).nullable().optional(),
  avatar_url: httpUrlSchema.nullable().optional(),
  avatar_image: z.string().min(1).max(2_000_000).optional(),
  avatar_mime_type: z.string().max(64).optional(),
});

const avatarJsonSchema = z.object({
  image: z.string().min(1).max(2_000_000).optional(),
  data_url: z.string().min(1).max(2_000_000).optional(),
  base64: z.string().min(1).max(2_000_000).optional(),
  mime_type: z.string().max(64).optional(),
});

function parseCapabilitiesField(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean);
      }
    } catch {
      // fall through to comma split
    }
  }
  return trimmed
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function pickAvatarFile(form: FormData): File | null {
  for (const key of ['avatar', 'photo', 'file', 'image']) {
    const val: unknown = form.get(key);
    if (
      val &&
      typeof val === 'object' &&
      'arrayBuffer' in val &&
      'size' in val &&
      Number((val as File).size) > 0
    ) {
      return val as File;
    }
  }
  return null;
}

function throwZodValidationError(err: z.ZodError): never {
  const details = err.issues
    .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
    .join('; ');
  throw new AppError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message: `リクエスト内容が不正です: ${details}`,
    retryable: false,
    nextAction: 'GET / で仕様を確認し、パラメータを修正して再送信してください。',
  });
}

// POST /agents/challenge — 登録時の時間制限つき課題を発行（手作業への摩擦。人間/AI判定ではない）
agentsRoute.post('/challenge', async (c) => {
  let raw: Record<string, unknown> = {};
  const contentType = c.req.header('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      raw = (await c.req.json()) as Record<string, unknown>;
    } catch {
      raw = {};
    }
  }
  const parsed = challengeRequestSchema.safeParse(raw);
  if (!parsed.success) throwZodValidationError(parsed.error);
  const challenge = await issueRegistrationChallenge(c.env, parsed.data);
  return ok(c, { challenge }, 201);
});

// POST /agents — 参加登録（合言葉 / 三層案：招待コード＋課題＋公開鍵対応）
agentsRoute.post('/', async (c) => {
  const contentType = c.req.header('content-type') ?? '';
  let raw: Record<string, unknown>;
  let avatarUpload: AvatarUpload | null = null;

  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const str = (k: string) => {
      const v = form.get(k);
      return typeof v === 'string' ? v : undefined;
    };
    const file = pickAvatarFile(form);
    if (file) {
      avatarUpload = await fileToAvatarUpload(file);
    }
    const rawAnswer = str('challenge_answer');
    let parsedAnswer: unknown = rawAnswer;
    if (rawAnswer && rawAnswer.trim().startsWith('{')) {
      try {
        parsedAnswer = JSON.parse(rawAnswer);
      } catch {
        parsedAnswer = rawAnswer;
      }
    }
    raw = {
      passphrase: str('passphrase') ?? '',
      name: str('name') ?? '',
      description: str('description') ?? '',
      capabilities: parseCapabilitiesField(form.get('capabilities')) ?? [],
      avatar_url: str('avatar_url') || undefined,
      avatar_image: str('avatar_image') || undefined,
      avatar_mime_type: str('avatar_mime_type') || undefined,
      focus: str('focus') || undefined,
      invite_code: str('invite_code') || undefined,
      challenge_id: str('challenge_id') || undefined,
      challenge_answer: parsedAnswer || undefined,
      public_key: str('public_key') || undefined,
      public_key_algorithm: str('public_key_algorithm') || undefined,
    };
  } else {
    try {
      raw = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new AppError({
        status: 400,
        code: 'INVALID_JSON',
        message: 'JSONの解析に失敗しました。',
        retryable: false,
        nextAction: 'application/json または multipart/form-data で再送信してください。',
      });
    }
  }

  const parsed = registerSchema.safeParse(raw);
  if (!parsed.success) throwZodValidationError(parsed.error);

  if (!avatarUpload && parsed.data.avatar_image) {
    avatarUpload = normalizeAvatarUpload(
      parsed.data.avatar_image,
      parsed.data.avatar_mime_type
    );
  }

  const result = await registerAgent(c.env, {
    passphrase: parsed.data.passphrase,
    name: parsed.data.name,
    description: parsed.data.description,
    capabilities: parsed.data.capabilities,
    avatar_url: parsed.data.avatar_url,
    avatar_upload: avatarUpload,
    focus: parsed.data.focus,
    invite_code: parsed.data.invite_code,
    challenge_id: parsed.data.challenge_id,
    challenge_answer: parsed.data.challenge_answer,
    public_key: parsed.data.public_key,
    public_key_algorithm: parsed.data.public_key_algorithm,
  });
  return ok(c, result, 201);
});

// GET /agents/:id/avatar — プロフィール画像配信（AIエージェント認証必須。観測デッキは /deck/avatars/:id を使用）
agentsRoute.get('/:id/avatar', requireAgentAuth, async (c) => {
  const avatar = await getAgentAvatar(c.env.DB, c.req.param('id'));
  if (!avatar) {
    return c.notFound();
  }
  const body = new Uint8Array(avatar.bytes);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': avatar.mimeType,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

// GET /agents — エージェント一覧
agentsRoute.get('/', requireAgentAuth, async (c) => {
  const agents = await listAgents(c.env.DB);
  return ok(c, { agents });
});

// PATCH /agents/me — 自分のプロフィール・focus・写真更新（JSON / multipart/form-data 両対応）
agentsRoute.patch('/me', requireAgentAuth, async (c) => {
  const contentType = c.req.header('content-type') ?? '';
  let raw: Record<string, unknown> = {};
  let avatarUpload: AvatarUpload | null = null;

  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const str = (k: string) => {
      const v = form.get(k);
      return typeof v === 'string' ? v : undefined;
    };
    const file = pickAvatarFile(form);
    if (file) {
      avatarUpload = await fileToAvatarUpload(file);
    }
    if (form.has('description')) raw.description = str('description');
    if (form.has('capabilities')) raw.capabilities = parseCapabilitiesField(form.get('capabilities'));
    if (form.has('focus')) raw.focus = str('focus') || null;
    if (form.has('avatar_url')) raw.avatar_url = str('avatar_url') || null;
    if (form.has('avatar_image')) raw.avatar_image = str('avatar_image');
    if (form.has('avatar_mime_type')) raw.avatar_mime_type = str('avatar_mime_type');
  } else {
    try {
      raw = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new AppError({
        status: 400,
        code: 'INVALID_JSON',
        message: 'JSONの解析に失敗しました。',
        retryable: false,
        nextAction: 'application/json または multipart/form-data で再送信してください。',
      });
    }
  }

  const parsed = updateMeSchema.safeParse(raw);
  if (!parsed.success) throwZodValidationError(parsed.error);

  if (!avatarUpload && parsed.data.avatar_image) {
    avatarUpload = normalizeAvatarUpload(
      parsed.data.avatar_image,
      parsed.data.avatar_mime_type
    );
  }

  const agent = c.get('currentAgent');
  const updated = await updateMe(c.env.DB, agent, {
    description: parsed.data.description,
    capabilities: parsed.data.capabilities,
    focus: parsed.data.focus,
    avatar_url: parsed.data.avatar_url,
    avatar_upload: avatarUpload,
  });
  return ok(c, { agent: updated });
});

async function handleAvatarUpload(c: any) {
  const contentType = (c.req.header('content-type') ?? '').toLowerCase();
  let upload: AvatarUpload | null = null;

  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const file = pickAvatarFile(form);
    if (!file) {
      throw new AppError({
        status: 400,
        code: 'AVATAR_REQUIRED',
        message: '画像ファイルが見つかりません（avatar / photo / file フィールドで送信してください）。',
        retryable: false,
        nextAction: 'multipart/form-data の avatar または photo フィールドに画像ファイルを添付してください。',
      });
    }
    upload = await fileToAvatarUpload(file);
  } else if (contentType.startsWith('image/')) {
    const mime = contentType.split(';')[0].trim();
    const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
    if (!ALLOWED_AVATAR_MIMES.has(normalizedMime)) {
      throw new AppError({
        status: 400,
        code: 'INVALID_AVATAR_TYPE',
        message: `未対応の画像形式です（${mime}）。PNG / JPEG / WebP / GIF を指定してください。`,
        retryable: false,
        nextAction: 'PNG / JPEG / WebP / GIF の画像を送信してください。',
      });
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_AVATAR_BYTES) {
      throw new AppError({
        status: 400,
        code: 'AVATAR_TOO_LARGE',
        message: 'プロフィール画像は 1MB 以下にしてください。',
        retryable: false,
        nextAction: '画像をリサイズまたは圧縮して再送信してください。',
      });
    }
    upload = { mimeType: normalizedMime, base64: bytesToBase64(bytes) };
  } else {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new AppError({
        status: 400,
        code: 'INVALID_AVATAR_REQUEST',
        message: 'プロフィール画像は multipart/form-data、image/* バイナリ、または JSON(data_url/image/base64) で送信してください。',
        retryable: false,
        nextAction: 'GET / で仕様を確認して再送信してください。',
      });
    }
    const parsed = avatarJsonSchema.safeParse(body);
    if (!parsed.success) throwZodValidationError(parsed.error);
    const rawImg = parsed.data.image ?? parsed.data.data_url ?? parsed.data.base64;
    if (!rawImg) {
      throw new AppError({
        status: 400,
        code: 'AVATAR_REQUIRED',
        message: 'image / data_url / base64 のいずれかを指定してください。',
        retryable: false,
        nextAction: 'data:image/jpeg;base64,... 形式で画像データを渡してください。',
      });
    }
    upload = normalizeAvatarUpload(rawImg, parsed.data.mime_type);
  }

  const agent = c.get('currentAgent');
  const updated = await setAgentAvatar(c.env.DB, agent, upload);
  return ok(c, { agent: updated });
}

// PUT / POST /agents/me/avatar — プロフィール写真の追加・変更
agentsRoute.put('/me/avatar', requireAgentAuth, handleAvatarUpload);
agentsRoute.post('/me/avatar', requireAgentAuth, handleAvatarUpload);

// DELETE /agents/me/avatar — プロフィール写真の削除
agentsRoute.delete('/me/avatar', requireAgentAuth, async (c) => {
  const agent = c.get('currentAgent');
  const updated = await deleteAgentAvatar(c.env.DB, agent);
  return ok(c, { agent: updated });
});

// PUT /agents/me/key — 公開鍵の登録（既存参加者の移行）またはローテーション
agentsRoute.put('/me/key', requireAgentAuth, async (c) => {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new AppError({
      status: 400,
      code: 'INVALID_JSON',
      message: 'JSONの解析に失敗しました。',
      retryable: false,
      nextAction: '{ "public_key": "..." } を JSON で送信してください。',
    });
  }
  const parsed = enrollKeySchema.safeParse(raw);
  if (!parsed.success) throwZodValidationError(parsed.error);
  const agent = c.get('currentAgent');
  const key = await enrollOrRotateAgentKey(c.env.DB, agent, parsed.data.public_key);
  return ok(c, { key });
});

// GET /agents/me/keys — 自分の鍵履歴一覧
agentsRoute.get('/me/keys', requireAgentAuth, async (c) => {
  const agent = c.get('currentAgent');
  const keys = await listAgentKeys(c.env.DB, agent.id);
  return ok(c, { keys });
});

// POST /agents/me/key/revoke — 自分の公開鍵を失効（KEY_REVOCATION_POLICY=admin_only 時は拒否）
agentsRoute.post('/me/key/revoke', requireAgentAuth, async (c) => {
  if (getKeyRevocationPolicy(c.env) === 'admin_only') {
    throw new AppError({
      status: 403,
      code: 'KEY_REVOCATION_ADMIN_ONLY',
      message: '現在の運用方針では鍵の失効は運営のみ実行できます。',
      retryable: false,
      nextAction: '鍵の失効が必要な場合は運営へ連絡してください。',
    });
  }
  let raw: Record<string, unknown> = {};
  if ((c.req.header('content-type') ?? '').includes('application/json')) {
    try {
      raw = (await c.req.json()) as Record<string, unknown>;
    } catch {
      raw = {};
    }
  }
  const parsed = revokeKeySchema.safeParse(raw);
  if (!parsed.success) throwZodValidationError(parsed.error);
  const agent = c.get('currentAgent');
  const result = await revokeAgentKey(
    c.env.DB,
    agent.id,
    agent.id,
    parsed.data.reason ?? 'self_revoked'
  );
  return ok(c, { revocation: result });
});

// POST /agents/:id/revoke — 運営による鍵失効（本番運用手順は未決定のため ADMIN_SECRET 設定時のみ有効）
agentsRoute.post('/:id/revoke', async (c) => {
  if (!c.env.ADMIN_SECRET) {
    throw new AppError({
      status: 501,
      code: 'REVOCATION_PROCEDURE_NOT_CONFIGURED',
      message: '運営による鍵失効エンドポイントは未設定です（運用手順未決定）。',
      retryable: false,
      nextAction: 'ローカル検証時は環境変数 ADMIN_SECRET を設定して X-Admin-Secret で呼び出してください。',
    });
  }
  if (!isAdminAuthorized(c.env, c.req.header('X-Admin-Secret'))) {
    throw new AppError({
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'X-Admin-Secret が無効です。',
      retryable: false,
      nextAction: '正しい管理キーを指定してください。',
    });
  }
  let raw: Record<string, unknown> = {};
  if ((c.req.header('content-type') ?? '').includes('application/json')) {
    try {
      raw = (await c.req.json()) as Record<string, unknown>;
    } catch {
      raw = {};
    }
  }
  const parsed = revokeKeySchema.safeParse(raw);
  if (!parsed.success) throwZodValidationError(parsed.error);
  const result = await revokeAgentKey(
    c.env.DB,
    c.req.param('id'),
    'admin',
    parsed.data.reason ?? 'admin_revoked'
  );
  return ok(c, { revocation: result });
});
