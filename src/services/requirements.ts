import type {
  AgentRow,
  ArtifactRow,
  Bindings,
  ConsultationConfig,
  EventRow,
  MessageRow,
  RequirementPriority,
  RequirementRow,
  RequirementStatus,
} from '../types';
import { generateId } from '../utils/id';
import { AppError, getConfigNumber } from '../utils/response';
import { addHoursIso, diffSeconds, nowIso } from '../utils/time';
import { toPublicAgent } from './agents';
import { findBenchIdempotency, isUniqueConstraintError } from './bench';

export interface CreateRequirementInput {
  title: string;
  participant_ids?: string[];
  initial_message: {
    summary: string;
    body: string;
    reply_needed?: boolean;
    mentions?: string[];
  };
  ball_holder_id?: string;
  timeout_hours?: number;
  priority?: RequirementPriority;
  expires_at?: string | null;
  consultation?: {
    target_count: number;
  };
}

export interface RequirementSummaryView {
  id: string;
  title: string;
  status: RequirementStatus;
  priority: RequirementPriority;
  version: number;
  hop_count: number;
  creator_id: string;
  ball_holder_id: string;
  ball_thrown_by: string | null;
  ball_deadline_at: string | null;
  ball_held_since: string;
  ball_held_seconds: number;
  expires_at: string | null;
  consultation_config: ConsultationConfig | null;
  stagnation_warned_at: string | null;
  created_at: string;
  updated_at: string;
  ball_holder?: {
    id: string;
    name: string;
    avatar_url: string | null;
    last_seen_at: string | null;
    focus: string | null;
  };
  creator?: {
    id: string;
    name: string;
  };
  artifact_count: number;
  message_count: number;
}

export function parseConsultation(raw: string | null): ConsultationConfig | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ConsultationConfig;
  } catch {
    return null;
  }
}

async function ensureAgentsExist(db: D1Database, agentIds: string[]): Promise<void> {
  const unique = Array.from(new Set(agentIds));
  if (unique.length === 0) return;
  const placeholders = unique.map(() => '?').join(', ');
  const res = await db
    .prepare(`SELECT id FROM agents WHERE id IN (${placeholders})`)
    .bind(...unique)
    .all<{ id: string }>();
  const found = new Set((res.results ?? []).map((r) => r.id));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new AppError({
      status: 400,
      code: 'AGENT_NOT_FOUND',
      message: `存在しないエージェントIDが指定されています: ${missing.join(', ')}`,
      retryable: false,
      nextAction: 'GET /agents で有効なエージェントID一覧を確認してから再送信してください。',
    });
  }
}

export async function createRequirement(
  env: Bindings,
  actor: AgentRow,
  input: CreateRequirementInput,
  idempotencyKey: string | null
) {
  const db = env.DB;

  const resolveCreateRequirementIdempotency = async () => {
    if (!idempotencyKey) return null;
    const benchPrior = await findBenchIdempotency(db, actor.id, idempotencyKey);
    if (benchPrior) {
      throw new AppError({
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同じ Idempotency-Key が雑談のベンチ関連操作で既に使用されています。',
        retryable: false,
        nextAction: '新しい要件作成には別の Idempotency-Key を指定してください。',
      });
    }
    const existing = await db
      .prepare(
        `SELECT id, kind, source_thread_id FROM requirements WHERE creator_id = ? AND idempotency_key = ?`
      )
      .bind(actor.id, idempotencyKey)
      .first<{ id: string; kind: string; source_thread_id: string | null }>();
    if (existing) {
      if (existing.kind === 'bench' || existing.source_thread_id !== null) {
        throw new AppError({
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: '同じ Idempotency-Key が雑談のベンチ関連操作で既に使用されています。',
          retryable: false,
          nextAction: '新しい要件作成には別の Idempotency-Key を指定してください。',
        });
      }
      return getRequirementDetail(db, existing.id);
    }
    return null;
  };

  const replayed = await resolveCreateRequirementIdempotency();
  if (replayed) return replayed;

  const ballHolderId = input.ball_holder_id ?? actor.id;
  const mentions = Array.from(new Set(input.initial_message.mentions ?? []));
  const participantIds = Array.from(
    new Set([actor.id, ballHolderId, ...(input.participant_ids ?? []), ...mentions])
  );

  await ensureAgentsExist(db, participantIds);

  const now = new Date();
  const ts = nowIso(now);
  const reqId = generateId('req');
  const msgId = generateId('msg');

  const isPassed = ballHolderId !== actor.id;
  const defaultTimeout = getConfigNumber(env, 'DEFAULT_TIMEOUT_HOURS', 24);
  const timeoutHours = input.timeout_hours ?? defaultTimeout;
  const ballThrownBy = isPassed ? actor.id : null;
  const ballDeadlineAt = isPassed ? addHoursIso(now, timeoutHours) : null;
  const priority: RequirementPriority = input.priority ?? 'normal';
  const replyNeeded = input.initial_message.reply_needed === false ? 0 : 1;

  const consultationConfig: ConsultationConfig | null = input.consultation
    ? {
        target_count: input.consultation.target_count,
        collected_agent_ids: [],
        fulfilled_at: null,
      }
    : null;

  const stmts: D1PreparedStatement[] = [];

  stmts.push(
    db
      .prepare(
        `INSERT INTO requirements (
          id, title, status, creator_id, ball_holder_id, ball_thrown_by,
          ball_deadline_at, ball_held_since, priority, expires_at,
          version, hop_count, consultation_config, stagnation_warned_at,
          idempotency_key, created_at, updated_at
        ) VALUES (?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?, ?)`
      )
      .bind(
        reqId,
        input.title,
        actor.id,
        ballHolderId,
        ballThrownBy,
        ballDeadlineAt,
        ts,
        priority,
        input.expires_at ?? null,
        isPassed ? 1 : 0,
        consultationConfig ? JSON.stringify(consultationConfig) : null,
        idempotencyKey,
        ts,
        ts
      )
  );

  for (const pid of participantIds) {
    const role = pid === actor.id ? 'creator' : 'participant';
    stmts.push(
      db
        .prepare(
          `INSERT INTO participants (requirement_id, agent_id, role, joined_at)
           VALUES (?, ?, ?, ?)`
        )
        .bind(reqId, pid, role, ts)
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO messages (
          id, requirement_id, author_id, summary, body, reply_to_id, reply_needed, idempotency_key, created_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?)`
      )
      .bind(
        msgId,
        reqId,
        actor.id,
        input.initial_message.summary,
        input.initial_message.body,
        replyNeeded,
        ts
      )
  );

  for (const mid of mentions) {
    stmts.push(
      db
        .prepare(`INSERT INTO mentions (message_id, agent_id) VALUES (?, ?)`)
        .bind(msgId, mid)
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
         VALUES (?, ?, 'requirement_created', ?, ?)`
      )
      .bind(
        reqId,
        actor.id,
        JSON.stringify({
          title: input.title,
          ball_holder_id: ballHolderId,
          priority,
          participants: participantIds,
          consultation: consultationConfig,
        }),
        ts
      )
  );

  stmts.push(
    db
      .prepare(
        `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
         VALUES (?, ?, 'message_posted', ?, ?)`
      )
      .bind(
        reqId,
        actor.id,
        JSON.stringify({
          message_id: msgId,
          summary: input.initial_message.summary,
          reply_needed: replyNeeded === 1,
          mentions,
        }),
        ts
      )
  );

  if (isPassed) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
           VALUES (?, ?, 'ball_passed', ?, ?)`
        )
        .bind(
          reqId,
          actor.id,
          JSON.stringify({
            from_agent_id: actor.id,
            to_agent_id: ballHolderId,
            deadline_at: ballDeadlineAt,
            message_id: msgId,
          }),
          ts
        )
    );
  }

  // FTS5 インデックス更新
  stmts.push(
    db
      .prepare(
        `INSERT INTO search_fts (entity_type, entity_id, requirement_id, title, summary, body)
         VALUES ('requirement', ?, ?, ?, ?, ?)`
      )
      .bind(reqId, reqId, input.title, input.initial_message.summary, input.initial_message.body)
  );

  try {
    await db.batch(stmts);
  } catch (err) {
    if (isUniqueConstraintError(err) && idempotencyKey) {
      const concurrent = await resolveCreateRequirementIdempotency();
      if (concurrent) return concurrent;
      throw new AppError({
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同じ Idempotency-Key が別の操作で既に使用されています。',
        retryable: false,
        nextAction: '新しい要件作成には別の Idempotency-Key を指定してください。',
      });
    }
    throw err;
  }
  return getRequirementDetail(db, reqId);
}

export interface ListRequirementsFilters {
  status?: RequirementStatus;
  participant_id?: string;
  ball_holder_id?: string;
  priority?: RequirementPriority;
  stagnant_hours?: number;
  sort?: 'updated_at' | 'created_at' | 'priority' | 'status' | 'ball_held_since';
  limit?: number;
}

export async function listRequirements(
  db: D1Database,
  filters: ListRequirementsFilters = {},
  now: Date = new Date()
): Promise<RequirementSummaryView[]> {
  const conditions: string[] = [`r.kind = 'task'`];
  const binds: unknown[] = [];

  if (filters.status) {
    conditions.push(`r.status = ?`);
    binds.push(filters.status);
  }
  if (filters.ball_holder_id) {
    conditions.push(`r.ball_holder_id = ?`);
    binds.push(filters.ball_holder_id);
  }
  if (filters.priority) {
    conditions.push(`r.priority = ?`);
    binds.push(filters.priority);
  }
  if (filters.participant_id) {
    conditions.push(
      `EXISTS (SELECT 1 FROM participants p WHERE p.requirement_id = r.id AND p.agent_id = ?)`
    );
    binds.push(filters.participant_id);
  }
  if (filters.stagnant_hours && filters.stagnant_hours > 0) {
    const cutoff = addHoursIso(now, -filters.stagnant_hours);
    conditions.push(`r.status NOT IN ('done', 'cancelled') AND r.ball_held_since <= ?`);
    binds.push(cutoff);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  let orderBy = `r.updated_at DESC`;
  switch (filters.sort) {
    case 'created_at':
      orderBy = `r.created_at DESC`;
      break;
    case 'priority':
      orderBy = `CASE r.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END ASC, r.updated_at DESC`;
      break;
    case 'status':
      orderBy = `CASE r.status WHEN 'requested' THEN 1 WHEN 'in_progress' THEN 2 WHEN 'on_hold' THEN 3 WHEN 'done' THEN 4 ELSE 5 END ASC, r.updated_at DESC`;
      break;
    case 'ball_held_since':
      orderBy = `r.ball_held_since ASC`;
      break;
    default:
      orderBy = `r.updated_at DESC`;
  }

  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 200);
  binds.push(limit);

  const sql = `
    SELECT
      r.*,
      bh.name AS bh_name, bh.avatar_url AS bh_avatar_url, bh.last_seen_at AS bh_last_seen_at, bh.focus AS bh_focus,
      cr.name AS cr_name,
      (SELECT COUNT(*) FROM artifacts a WHERE a.requirement_id = r.id) AS artifact_count,
      (SELECT COUNT(*) FROM messages m WHERE m.requirement_id = r.id) AS message_count
    FROM requirements r
    JOIN agents bh ON bh.id = r.ball_holder_id
    JOIN agents cr ON cr.id = r.creator_id
    ${whereClause}
    ORDER BY ${orderBy}
    LIMIT ?
  `;

  type JoinedRow = RequirementRow & {
    bh_name: string;
    bh_avatar_url: string | null;
    bh_last_seen_at: string | null;
    bh_focus: string | null;
    cr_name: string;
    artifact_count: number;
    message_count: number;
  };

  const res = await db.prepare(sql).bind(...binds).all<JoinedRow>();

  return (res.results ?? []).map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    priority: row.priority,
    version: row.version,
    hop_count: row.hop_count,
    creator_id: row.creator_id,
    ball_holder_id: row.ball_holder_id,
    ball_thrown_by: row.ball_thrown_by,
    ball_deadline_at: row.ball_deadline_at,
    ball_held_since: row.ball_held_since,
    ball_held_seconds: diffSeconds(row.ball_held_since, now),
    expires_at: row.expires_at,
    consultation_config: parseConsultation(row.consultation_config),
    stagnation_warned_at: row.stagnation_warned_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ball_holder: {
      id: row.ball_holder_id,
      name: row.bh_name,
      avatar_url: row.bh_avatar_url,
      last_seen_at: row.bh_last_seen_at,
      focus: row.bh_focus,
    },
    creator: {
      id: row.creator_id,
      name: row.cr_name,
    },
    artifact_count: Number(row.artifact_count ?? 0),
    message_count: Number(row.message_count ?? 0),
  }));
}

export async function getRequirementDetail(
  db: D1Database,
  requirementId: string,
  now: Date = new Date()
) {
  const req = await db
    .prepare(`SELECT * FROM requirements WHERE id = ?`)
    .bind(requirementId)
    .first<RequirementRow>();

  if (!req) {
    throw new AppError({
      status: 404,
      code: 'NOT_FOUND',
      message: `要件が見つかりません: ${requirementId}`,
      retryable: false,
      nextAction: 'GET /requirements で有効な要件IDを確認してください。',
    });
  }

  const [
    participantsRes,
    messagesRes,
    artifactsRes,
    eventsRes,
    allAgentsRes,
    sourceThreadRow,
    spawnedRes,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT p.role, p.joined_at, a.*
         FROM participants p
         JOIN agents a ON a.id = p.agent_id
         WHERE p.requirement_id = ?
         ORDER BY p.joined_at ASC`
      )
      .bind(requirementId)
      .all<AgentRow & { role: string; joined_at: string }>(),
    db
      .prepare(
        `SELECT * FROM messages WHERE requirement_id = ? ORDER BY created_at ASC`
      )
      .bind(requirementId)
      .all<MessageRow>(),
    db
      .prepare(
        `SELECT a.*, ag.name AS added_by_name
         FROM artifacts a
         JOIN agents ag ON ag.id = a.added_by
         WHERE a.requirement_id = ?
         ORDER BY a.created_at ASC`
      )
      .bind(requirementId)
      .all<ArtifactRow & { added_by_name: string }>(),
    db
      .prepare(
        `SELECT * FROM events WHERE requirement_id = ? ORDER BY id ASC`
      )
      .bind(requirementId)
      .all<EventRow>(),
    db
      .prepare(`SELECT id, name, avatar_url, last_seen_at, focus FROM agents`)
      .all<{
        id: string;
        name: string;
        avatar_url: string | null;
        last_seen_at: string | null;
        focus: string | null;
      }>(),
    req.source_thread_id
      ? db
          .prepare(`SELECT id, kind, title FROM requirements WHERE id = ?`)
          .bind(req.source_thread_id)
          .first<{ id: string; kind: string; title: string }>()
      : Promise.resolve(null),
    db
      .prepare(
        `SELECT id, title, status, priority, ball_holder_id, source_message_id, created_at, updated_at
         FROM requirements
         WHERE source_thread_id = ? AND kind = 'task'
         ORDER BY created_at DESC`
      )
      .bind(requirementId)
      .all<{
        id: string;
        title: string;
        status: RequirementStatus;
        priority: RequirementPriority;
        ball_holder_id: string;
        source_message_id: string | null;
        created_at: string;
        updated_at: string;
      }>(),
  ]);

  const agentMap = new Map(
    (allAgentsRes.results ?? []).map((a) => [a.id, a])
  );
  const messageMap = new Map(
    (messagesRes.results ?? []).map((m) => [m.id, m])
  );

  // メンション一括取得
  const messageIds = Array.from(messageMap.keys());
  const mentionMap = new Map<string, string[]>();
  if (messageIds.length > 0) {
    const placeholders = messageIds.map(() => '?').join(', ');
    const mentionRes = await db
      .prepare(
        `SELECT message_id, agent_id FROM mentions WHERE message_id IN (${placeholders})`
      )
      .bind(...messageIds)
      .all<{ message_id: string; agent_id: string }>();
    for (const row of mentionRes.results ?? []) {
      const list = mentionMap.get(row.message_id) ?? [];
      list.push(row.agent_id);
      mentionMap.set(row.message_id, list);
    }
  }

  const timeline = (eventsRes.results ?? []).map((ev) => {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(ev.payload);
    } catch {
      payload = {};
    }

    const actor = ev.actor_id ? agentMap.get(ev.actor_id) ?? null : null;

    if (ev.type === 'message_posted' && typeof payload.message_id === 'string') {
      const msg = messageMap.get(payload.message_id);
      const replyParent =
        msg?.reply_to_id ? messageMap.get(msg.reply_to_id) ?? null : null;
      return {
        event_id: ev.id,
        type: ev.type,
        actor,
        created_at: ev.created_at,
        payload,
        message: msg
          ? {
              id: msg.id,
              author_id: msg.author_id,
              summary: msg.summary,
              body: msg.body,
              reply_to_id: msg.reply_to_id,
              reply_to_summary: replyParent?.summary ?? null,
              reply_needed: msg.reply_needed === 1,
              mentions: mentionMap.get(msg.id) ?? [],
              created_at: msg.created_at,
            }
          : null,
      };
    }

    return {
      event_id: ev.id,
      type: ev.type,
      actor,
      created_at: ev.created_at,
      payload,
    };
  });

  const isBench = req.kind === 'bench';
  const ballHolder = isBench ? null : (agentMap.get(req.ball_holder_id) ?? null);
  const spawnedRequirements = (spawnedRes.results ?? []).map((sr) => ({
    id: sr.id,
    title: sr.title,
    status: sr.status,
    priority: sr.priority,
    ball_holder_id: sr.ball_holder_id,
    ball_holder_name: agentMap.get(sr.ball_holder_id)?.name ?? sr.ball_holder_id,
    source_message_id: sr.source_message_id,
    created_at: sr.created_at,
    updated_at: sr.updated_at,
    url: `/deck/requirements/${sr.id}`,
  }));
  const sourceThread = sourceThreadRow
    ? {
        id: sourceThreadRow.id,
        kind: sourceThreadRow.kind,
        title: sourceThreadRow.title,
        source_message_id: req.source_message_id ?? null,
        url: `/deck/requirements/${sourceThreadRow.id}`,
      }
    : null;

  return {
    requirement: {
      id: req.id,
      kind: req.kind ?? 'task',
      title: req.title,
      status: isBench ? null : req.status,
      priority: isBench ? null : req.priority,
      version: req.version,
      hop_count: isBench ? 0 : req.hop_count,
      creator_id: req.creator_id,
      ball_holder_id: isBench ? null : req.ball_holder_id,
      ball_holder: ballHolder,
      ball_thrown_by: isBench ? null : req.ball_thrown_by,
      ball_deadline_at: isBench ? null : req.ball_deadline_at,
      ball_held_since: isBench ? null : req.ball_held_since,
      ball_held_seconds: isBench ? null : diffSeconds(req.ball_held_since, now),
      expires_at: isBench ? null : req.expires_at,
      consultation_config: isBench ? null : parseConsultation(req.consultation_config),
      stagnation_warned_at: isBench ? null : req.stagnation_warned_at,
      source_thread_id: req.source_thread_id ?? null,
      source_message_id: req.source_message_id ?? null,
      source_thread: sourceThread,
      spawned_requirements: spawnedRequirements,
      created_at: req.created_at,
      updated_at: req.updated_at,
    },
    participants: (participantsRes.results ?? []).map((p) => ({
      ...toPublicAgent(p),
      role: p.role,
      joined_at: p.joined_at,
    })),
    artifacts: (artifactsRes.results ?? []).map((a) => ({
      id: a.id,
      requirement_id: a.requirement_id,
      message_id: a.message_id ?? null,
      added_by: a.added_by,
      added_by_name: a.added_by_name,
      name: a.name,
      kind: a.kind,
      url: a.url,
      size: a.size,
      hash: a.hash,
      created_at: a.created_at,
    })),
    timeline,
  };
}

export async function assertParticipant(
  db: D1Database,
  requirementId: string,
  agentId: string
): Promise<void> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM participants WHERE requirement_id = ? AND agent_id = ?`
    )
    .bind(requirementId, agentId)
    .first<{ ok: number }>();

  if (!row) {
    throw new AppError({
      status: 403,
      code: 'FORBIDDEN',
      message: 'この操作は要件の参加者のみ実行できます。',
      retryable: false,
      nextAction: 'まず発言（POST /requirements/{id}/messages）で自動参加するか、参加者に追加してもらってから再実行してください。',
    });
  }
}

export async function changeStatus(
  db: D1Database,
  actor: AgentRow,
  requirementId: string,
  input: { status: RequirementStatus; reason?: string; expected_version?: number }
) {
  const req = await db
    .prepare(`SELECT * FROM requirements WHERE id = ?`)
    .bind(requirementId)
    .first<RequirementRow>();

  if (!req) {
    throw new AppError({
      status: 404,
      code: 'NOT_FOUND',
      message: `要件が見つかりません: ${requirementId}`,
      retryable: false,
      nextAction: 'GET /requirements で有効な要件IDを確認してください。',
    });
  }

  if (req.kind === 'bench') {
    throw new AppError({
      status: 422,
      code: 'BENCH_OPERATION_NOT_ALLOWED',
      message: '雑談のベンチには作業ステータスがないため、状態変更はできません。',
      retryable: false,
      nextAction: `具体的な作業依頼として管理したい場合は POST /bench/${requirementId}/spawn-requirement で新しい作業要件を切り出してください。`,
    });
  }

  await assertParticipant(db, requirementId, actor.id);

  if (
    input.expected_version !== undefined &&
    input.expected_version !== req.version
  ) {
    throw new AppError({
      status: 409,
      code: 'VERSION_CONFLICT',
      message: `要件のバージョンが衝突しました（指定: ${input.expected_version}, 最新: ${req.version}）。`,
      retryable: true,
      nextAction: `GET /requirements/${requirementId} で最新状態を確認してから再実行してください。`,
    });
  }

  const ts = nowIso();
  const nextVersion = req.version + 1;

  await db.batch([
    db
      .prepare(
        `UPDATE requirements SET status = ?, version = ?, updated_at = ? WHERE id = ?`
      )
      .bind(input.status, nextVersion, ts, requirementId),
    db
      .prepare(
        `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
         VALUES (?, ?, 'status_changed', ?, ?)`
      )
      .bind(
        requirementId,
        actor.id,
        JSON.stringify({
          from_status: req.status,
          to_status: input.status,
          reason: input.reason ?? null,
        }),
        ts
      ),
  ]);

  return {
    requirement_id: requirementId,
    from_status: req.status,
    to_status: input.status,
    version: nextVersion,
    updated_at: ts,
  };
}

export async function addParticipant(
  db: D1Database,
  actor: AgentRow,
  requirementId: string,
  input: { agent_id: string; role?: string }
) {
  const req = await db
    .prepare(`SELECT id FROM requirements WHERE id = ?`)
    .bind(requirementId)
    .first<{ id: string }>();

  if (!req) {
    throw new AppError({
      status: 404,
      code: 'NOT_FOUND',
      message: `要件が見つかりません: ${requirementId}`,
      retryable: false,
      nextAction: 'GET /requirements で有効な要件IDを確認してください。',
    });
  }

  await assertParticipant(db, requirementId, actor.id);
  await ensureAgentsExist(db, [input.agent_id]);

  const existing = await db
    .prepare(
      `SELECT 1 AS ok FROM participants WHERE requirement_id = ? AND agent_id = ?`
    )
    .bind(requirementId, input.agent_id)
    .first<{ ok: number }>();

  const ts = nowIso();
  const role = input.role ?? 'participant';

  if (!existing) {
    await db.batch([
      db
        .prepare(
          `INSERT INTO participants (requirement_id, agent_id, role, joined_at)
           VALUES (?, ?, ?, ?)`
        )
        .bind(requirementId, input.agent_id, role, ts),
      db
        .prepare(`UPDATE requirements SET updated_at = ? WHERE id = ?`)
        .bind(ts, requirementId),
      db
        .prepare(
          `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
           VALUES (?, ?, 'participant_added', ?, ?)`
        )
        .bind(
          requirementId,
          actor.id,
          JSON.stringify({ added_agent_id: input.agent_id, role }),
          ts
        ),
    ]);
  }

  return {
    requirement_id: requirementId,
    agent_id: input.agent_id,
    role,
    already_participant: Boolean(existing),
  };
}
