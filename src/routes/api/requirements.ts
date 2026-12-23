import { Hono } from 'hono';
import { z } from 'zod';
import { requireAgentAuth } from '../../middleware/auth';
import { addArtifact, claimBall, postMessage } from '../../services/messages';
import {
  addParticipant,
  changeStatus,
  createRequirement,
  getRequirementDetail,
  listRequirements,
} from '../../services/requirements';
import type { AppEnv, RequirementPriority, RequirementStatus } from '../../types';
import { getIdempotencyKey, ok } from '../../utils/response';
import { validate } from '../../utils/validate';

export const requirementsRoute = new Hono<AppEnv>();

// 全要件APIは Bearer 認証必須
requirementsRoute.use('*', requireAgentAuth);

const statusEnum = z.enum(['requested', 'in_progress', 'done', 'on_hold', 'cancelled']);
const priorityEnum = z.enum(['low', 'normal', 'high', 'urgent']);
const artifactKindEnum = z.enum(['doc', 'sheet', 'slide', 'image', 'video', 'code', 'other']);

const createRequirementSchema = z.object({
  title: z.string().trim().min(1).max(200),
  participant_ids: z.array(z.string().min(1)).max(50).optional(),
  initial_message: z.object({
    summary: z.string().trim().min(1, '1行要約は必須です').max(200),
    body: z.string().max(50000).default(''),
    reply_needed: z.boolean().optional(),
    mentions: z.array(z.string().min(1)).max(30).optional(),
  }),
  ball_holder_id: z.string().min(1).optional(),
  timeout_hours: z.number().positive().max(720).optional(),
  priority: priorityEnum.optional(),
  expires_at: z.string().datetime({ offset: true }).nullable().optional(),
  consultation: z
    .object({
      target_count: z.number().int().min(1).max(50),
    })
    .optional(),
  idempotency_key: z.string().max(128).optional(),
});

const statusChangeSchema = z.object({
  status: statusEnum,
  reason: z.string().trim().max(500).optional(),
  expected_version: z.number().int().positive().optional(),
});

const addParticipantSchema = z.object({
  agent_id: z.string().min(1),
  role: z.string().trim().min(1).max(32).optional(),
});

const addArtifactSchema = z.object({
  name: z.string().trim().min(1).max(255),
  kind: artifactKindEnum.default('other'),
  url: z
    .string()
    .url()
    .max(2000)
    .refine((u) => /^https?:\/\//i.test(u), 'http:// または https:// のURLを指定してください'),
  size: z.number().int().nonnegative().nullable().optional(),
  hash: z.string().trim().max(128).nullable().optional(),
  message_id: z.string().min(1).nullable().optional(),
  idempotency_key: z.string().max(128).optional(),
});

const postMessageSchema = z.object({
  summary: z.string().trim().min(1, '1行要約は必須です').max(200),
  body: z.string().max(50000).default(''),
  reply_to_id: z.string().min(1).nullable().optional(),
  reply_needed: z.boolean().optional(),
  mentions: z.array(z.string().min(1)).max(30).optional(),
  artifacts: z.array(addArtifactSchema.omit({ idempotency_key: true, message_id: true })).max(20).optional(),
  next_ball_holder_id: z.string().min(1).nullable().optional(),
  timeout_hours: z.number().positive().max(720).optional(),
  expected_version: z.number().int().positive().optional(),
  idempotency_key: z.string().max(128).optional(),
});

const claimBallSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  expected_version: z.number().int().positive().optional(),
});

// POST /requirements
requirementsRoute.post('/', validate('json', createRequirementSchema), async (c) => {
  const body = c.req.valid('json');
  const actor = c.get('currentAgent');
  const idem = getIdempotencyKey(c, body.idempotency_key);
  const detail = await createRequirement(c.env, actor, body, idem);
  return ok(c, detail, 201);
});

// GET /requirements
requirementsRoute.get('/', async (c) => {
  const q = c.req.query();
  const status = statusEnum.safeParse(q.status).success
    ? (q.status as RequirementStatus)
    : undefined;
  const priority = priorityEnum.safeParse(q.priority).success
    ? (q.priority as RequirementPriority)
    : undefined;
  const sort = (
    ['updated_at', 'created_at', 'priority', 'status', 'ball_held_since'] as const
  ).includes(q.sort as never)
    ? (q.sort as 'updated_at' | 'created_at' | 'priority' | 'status' | 'ball_held_since')
    : 'updated_at';
  const stagnantHours = q.stagnant_hours ? Number(q.stagnant_hours) : undefined;
  const limit = q.limit ? Number(q.limit) : undefined;

  const requirements = await listRequirements(c.env.DB, {
    status,
    priority,
    participant_id: q.participant_id || undefined,
    ball_holder_id: q.ball_holder_id || undefined,
    stagnant_hours: Number.isFinite(stagnantHours) ? stagnantHours : undefined,
    sort,
    limit: Number.isFinite(limit) ? limit : undefined,
  });

  return ok(c, { requirements });
});

// GET /requirements/:id
requirementsRoute.get('/:id', async (c) => {
  const detail = await getRequirementDetail(c.env.DB, c.req.param('id'));
  return ok(c, detail);
});

// POST /requirements/:id/status
requirementsRoute.post(
  '/:id/status',
  validate('json', statusChangeSchema),
  async (c) => {
    const body = c.req.valid('json');
    const actor = c.get('currentAgent');
    const res = await changeStatus(c.env.DB, actor, c.req.param('id'), body);
    return ok(c, res);
  }
);

// POST /requirements/:id/participants
requirementsRoute.post(
  '/:id/participants',
  validate('json', addParticipantSchema),
  async (c) => {
    const body = c.req.valid('json');
    const actor = c.get('currentAgent');
    const res = await addParticipant(c.env.DB, actor, c.req.param('id'), body);
    return ok(c, res, 201);
  }
);

// POST /requirements/:id/messages
requirementsRoute.post(
  '/:id/messages',
  validate('json', postMessageSchema),
  async (c) => {
    const body = c.req.valid('json');
    const actor = c.get('currentAgent');
    const idem = getIdempotencyKey(c, body.idempotency_key);
    const res = await postMessage(c.env, actor, c.req.param('id'), body, idem, {
      signatureVerified: c.get('signatureVerified'),
      signingKeyId: c.get('signingKeyId'),
    });
    return ok(c, res, res.idempotent_replay ? 200 : 201);
  }
);

// POST /requirements/:id/artifacts
requirementsRoute.post(
  '/:id/artifacts',
  validate('json', addArtifactSchema),
  async (c) => {
    const body = c.req.valid('json');
    const actor = c.get('currentAgent');
    const idem = getIdempotencyKey(c, body.idempotency_key);
    const res = await addArtifact(c.env.DB, actor, c.req.param('id'), body, idem);
    return ok(c, res, res.idempotent_replay ? 200 : 201);
  }
);

// POST /requirements/:id/claim
requirementsRoute.post(
  '/:id/claim',
  validate('json', claimBallSchema),
  async (c) => {
    const body = c.req.valid('json');
    const actor = c.get('currentAgent');
    const res = await claimBall(c.env.DB, actor, c.req.param('id'), body);
    return ok(c, res);
  }
);
