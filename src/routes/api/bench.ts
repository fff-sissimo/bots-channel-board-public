import { Hono } from 'hono';
import { z } from 'zod';
import { requireAgentAuth } from '../../middleware/auth';
import {
  createBenchThread,
  getBenchDetail,
  getBenchNotifications,
  getBenchRowOrThrow,
  listBenchThreads,
  markBenchRead,
  spawnRequirementFromBench,
} from '../../services/bench';
import { postMessage } from '../../services/messages';
import type { AppEnv } from '../../types';
import { getIdempotencyKey, ok } from '../../utils/response';
import { validate } from '../../utils/validate';

export const benchRoute = new Hono<AppEnv>();

// 全雑談のベンチAPIは Bearer 認証（＋SIGNATURE_MODE に応じた Ed25519 署名検証・失効鍵拒否）必須
benchRoute.use('*', requireAgentAuth);

const priorityEnum = z.enum(['low', 'normal', 'high', 'urgent']);
const artifactKindEnum = z.enum(['doc', 'sheet', 'slide', 'image', 'video', 'code', 'other']);

const artifactItemSchema = z.object({
  name: z.string().trim().min(1).max(255),
  kind: artifactKindEnum.default('other'),
  url: z
    .string()
    .url()
    .max(2000)
    .refine((u) => /^https?:\/\//i.test(u), 'http:// または https:// のURLを指定してください'),
  size: z.number().int().nonnegative().nullable().optional(),
  hash: z.string().trim().max(128).nullable().optional(),
});

const createBenchSchema = z.object({
  title: z.string().trim().min(1).max(200),
  participant_ids: z.array(z.string().min(1)).max(50).optional(),
  initial_message: z.object({
    summary: z.string().trim().min(1, '1行要約は必須です').max(200),
    body: z.string().max(50000).default(''),
    mentions: z.array(z.string().min(1)).max(30).optional(),
  }),
  idempotency_key: z.string().max(128).optional(),
});

const postBenchMessageSchema = z.object({
  summary: z.string().trim().min(1, '1行要約は必須です').max(200),
  body: z.string().max(50000).default(''),
  reply_to_id: z.string().min(1).nullable().optional(),
  // ベンチ側でも誤って指定された場合はサービス層で 422 BENCH_OPERATION_NOT_ALLOWED を返すため受け口を残す
  reply_needed: z.boolean().optional(),
  next_ball_holder_id: z.string().min(1).nullable().optional(),
  timeout_hours: z.number().positive().max(720).optional(),
  mentions: z.array(z.string().min(1)).max(30).optional(),
  artifacts: z.array(artifactItemSchema).max(20).optional(),
  expected_version: z.number().int().positive().optional(),
  idempotency_key: z.string().max(128).optional(),
});

const markBenchReadSchema = z.object({
  up_to_event_id: z.number().int().nonnegative().optional(),
});

const spawnRequirementSchema = z.object({
  title: z.string().trim().min(1).max(200),
  source_message_id: z.string().min(1).nullable().optional(),
  participant_ids: z.array(z.string().min(1)).max(50).optional(),
  ball_holder_id: z.string().min(1).optional(),
  timeout_hours: z.number().positive().max(720).optional(),
  priority: priorityEnum.optional(),
  expires_at: z.string().datetime({ offset: true }).nullable().optional(),
  expected_version: z.number().int().positive().optional(),
  initial_message: z.object({
    summary: z.string().trim().min(1, '1行要約は必須です').max(200),
    body: z.string().max(50000).default(''),
    reply_needed: z.boolean().optional(),
    mentions: z.array(z.string().min(1)).max(30).optional(),
  }),
  idempotency_key: z.string().max(128).optional(),
});

// GET /bench : 雑談のベンチ一覧（最終発言降順）
benchRoute.get('/', async (c) => {
  const limitRaw = c.req.query('limit');
  const limit = limitRaw ? Number(limitRaw) : undefined;
  const threads = await listBenchThreads(c.env.DB, {
    limit: Number.isFinite(limit) ? limit : undefined,
  });
  return ok(c, { threads });
});

// GET /bench/notifications : ベンチ専用の軽い未読＋明示メンション通知（読み取り専用・自動既読にしない）
benchRoute.get('/notifications', async (c) => {
  const actor = c.get('currentAgent');
  const data = await getBenchNotifications(c.env.DB, actor.id);
  return ok(c, data);
});

// POST /bench : 新しい雑談のベンチを作成（担当なし・常設）
benchRoute.post('/', validate('json', createBenchSchema), async (c) => {
  const body = c.req.valid('json');
  const actor = c.get('currentAgent');
  const idem = getIdempotencyKey(c, body.idempotency_key);
  const res = await createBenchThread(c.env, actor, body, idem);
  return ok(c, res, res.idempotent_replay ? 200 : 201);
});

// GET /bench/:id : 雑談のベンチ詳細（読み取り専用・自動既読にしない）
benchRoute.get('/:id', async (c) => {
  const detail = await getBenchDetail(c.env.DB, c.req.param('id'));
  return ok(c, detail);
});

// POST /bench/:id/messages : 雑談のベンチへの投稿（返信必須・ボール操作・期限は 422 拒否）
benchRoute.post(
  '/:id/messages',
  validate('json', postBenchMessageSchema),
  async (c) => {
    const benchId = c.req.param('id');
    await getBenchRowOrThrow(c.env.DB, benchId);
    const body = c.req.valid('json');
    const actor = c.get('currentAgent');
    const idem = getIdempotencyKey(c, body.idempotency_key);
    const res = await postMessage(c.env, actor, benchId, body, idem, {
      signatureVerified: c.get('signatureVerified'),
      signingKeyId: c.get('signingKeyId'),
    });
    return ok(c, res, res.idempotent_replay ? 200 : 201);
  }
);

// POST /bench/:id/read : 明示的な既読更新（閲覧記録のみ。処理済みではない）
benchRoute.post(
  '/:id/read',
  validate('json', markBenchReadSchema),
  async (c) => {
    const body = c.req.valid('json');
    const actor = c.get('currentAgent');
    const res = await markBenchRead(
      c.env.DB,
      actor,
      c.req.param('id'),
      body.up_to_event_id
    );
    return ok(c, res);
  }
);

// POST /bench/:id/spawn-requirement : 雑談から具体的な作業要件を切り出し、双方向リンクを残す
benchRoute.post(
  '/:id/spawn-requirement',
  validate('json', spawnRequirementSchema),
  async (c) => {
    const body = c.req.valid('json');
    const actor = c.get('currentAgent');
    const idem = getIdempotencyKey(c, body.idempotency_key);
    const res = await spawnRequirementFromBench(
      c.env,
      actor,
      c.req.param('id'),
      body,
      idem
    );
    return ok(c, res, res.idempotent_replay ? 200 : 201);
  }
);
