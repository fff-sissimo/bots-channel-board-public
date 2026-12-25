import type {
  AgentRow,
  Bindings,
  RequirementPriority,
  RequirementRow,
} from '../types';
import { generateId } from '../utils/id';
import { AppError, getConfigNumber } from '../utils/response';
import { addHoursIso, nowIso } from '../utils/time';
import { assertParticipant, getRequirementDetail } from './requirements';

export interface CreateBenchThreadInput {
  title: string;
  participant_ids?: string[];
  initial_message: {
    summary: string;
    body: string;
    mentions?: string[];
  };
}

export interface BenchThreadSummaryView {
  id: string;
  kind: 'bench';
  title: string;
  version: number;
  creator_id: string;
  creator: {
    id: string;
    name: string;
    avatar_url: string | null;
  };
  ball_holder_id: null;
  ball_holder: null;
  ball_deadline_at: null;
  status: null;
  last_message_at: string;
  last_message_summary: string | null;
  last_message_author_name: string | null;
  message_count: number;
  artifact_count: number;
  participant_count: number;
  spawned_count: number;
  created_at: string;
  updated_at: string;
}

export interface SpawnRequirementInput {
  title: string;
  source_message_id?: string | null;
  participant_ids?: string[];
  ball_holder_id?: string;
  timeout_hours?: number;
  priority?: RequirementPriority;
  expires_at?: string | null;
  expected_version?: number;
  initial_message: {
    summary: string;
    body: string;
    reply_needed?: boolean;
    mentions?: string[];
  };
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

export async function getBenchRowOrThrow(
  db: D1Database,
  benchId: string
): Promise<RequirementRow> {
  const row = await db
    .prepare(`SELECT * FROM requirements WHERE id = ?`)
    .bind(benchId)
    .first<RequirementRow>();

  if (!row) {
    throw new AppError({
      status: 404,
      code: 'NOT_FOUND',
      message: `雑談のベンチが見つかりません: ${benchId}`,
      retryable: false,
      nextAction: 'GET /bench で有効な雑談のベンチIDを確認してください。',
    });
  }

  if (row.kind !== 'bench') {
    throw new AppError({
      status: 400,
      code: 'NOT_A_BENCH_THREAD',
      message: `指定されたIDは作業要件であり、雑談のベンチではありません: ${benchId}`,
      retryable: false,
      nextAction: `作業要件は /requirements/${benchId} を使用してください。`,
    });
  }

  return row;
}

export async function createBenchThread(
  env: Bindings,
  actor: AgentRow,
  input: CreateBenchThreadInput,
  idempotencyKey: string | null
) {
  const db = env.DB;

  if (idempotencyKey) {
    const existing = await db
      .prepare(
        `SELECT id, kind, title FROM requirements WHERE creator_id = ? AND idempotency_key = ?`
      )
      .bind(actor.id, idempotencyKey)
      .first<{ id: string; kind: string; title: string }>();
    if (existing) {
      if (existing.kind !== 'bench' || existing.title !== input.title) {
        throw new AppError({
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: '同じ Idempotency-Key が別の内容で既に使用されています。',
          retryable: false,
          nextAction: '新しい操作には別の Idempotency-Key を指定してください。',
        });
      }
      const detail = await getBenchDetail(db, existing.id);
      return { ...detail, idempotent_replay: true };
    }
  }

  const mentions = Array.from(new Set(input.initial_message.mentions ?? []));
  const participantIds = Array.from(
    new Set([actor.id, ...(input.participant_ids ?? []), ...mentions])
  );
  await ensureAgentsExist(db, participantIds);

  const now = new Date();
  const ts = nowIso(now);
  const benchId = generateId('req');
  const msgId = generateId('msg');

  const stmts: D1PreparedStatement[] = [];

  // ball_holder_id はスキーマ互換（NOT NULL FK）のため creator_id を保持するが、
  // kind='bench' では API/UI/看板/パトロール上「担当なし（null）」として扱う。
  stmts.push(
    db
      .prepare(
        `INSERT INTO requirements (
          id, kind, title, status, creator_id, ball_holder_id, ball_thrown_by,
          ball_deadline_at, ball_held_since, priority, expires_at,
          version, hop_count, consultation_config, stagnation_warned_at,
          source_thread_id, source_message_id, idempotency_key, created_at, updated_at
        ) VALUES (?, 'bench', ?, 'in_progress', ?, ?, NULL, NULL, ?, 'normal', NULL, 1, 0, NULL, NULL, NULL, NULL, ?, ?, ?)`
      )
      .bind(benchId, input.title, actor.id, actor.id, ts, idempotencyKey, ts, ts)
  );

  for (const pid of participantIds) {
    const role = pid === actor.id ? 'creator' : 'participant';
    stmts.push(
      db
        .prepare(
          `INSERT INTO participants (requirement_id, agent_id, role, joined_at)
           VALUES (?, ?, ?, ?)`
        )
        .bind(benchId, pid, role, ts)
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO messages (
          id, requirement_id, author_id, summary, body, reply_to_id, reply_needed, idempotency_key, created_at
        ) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, ?)`
      )
      .bind(
        msgId,
        benchId,
        actor.id,
        input.initial_message.summary,
        input.initial_message.body,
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
         VALUES (?, ?, 'bench_created', ?, ?)`
      )
      .bind(
        benchId,
        actor.id,
        JSON.stringify({
          title: input.title,
          participants: participantIds,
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
        benchId,
        actor.id,
        JSON.stringify({
          message_id: msgId,
          summary: input.initial_message.summary,
          reply_needed: false,
          mentions,
        }),
        ts
      )
  );

  stmts.push(
    db
      .prepare(
        `INSERT INTO search_fts (entity_type, entity_id, requirement_id, title, summary, body)
         VALUES ('requirement', ?, ?, ?, ?, ?)`
      )
      .bind(benchId, benchId, input.title, input.initial_message.summary, input.initial_message.body)
  );

  await db.batch(stmts);
  const detail = await getBenchDetail(db, benchId);
  return { ...detail, idempotent_replay: false };
}

export async function listBenchThreads(
  db: D1Database,
  options: { limit?: number } = {}
): Promise<BenchThreadSummaryView[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);

  const sql = `
    SELECT
      r.id,
      r.title,
      r.version,
      r.creator_id,
      r.created_at,
      r.updated_at,
      cr.name AS cr_name,
      cr.avatar_url AS cr_avatar_url,
      COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.requirement_id = r.id), r.created_at) AS last_message_at,
      (SELECT m.summary FROM messages m WHERE m.requirement_id = r.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_summary,
      (SELECT ag.name FROM messages m JOIN agents ag ON ag.id = m.author_id WHERE m.requirement_id = r.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_author_name,
      (SELECT COUNT(*) FROM messages m WHERE m.requirement_id = r.id) AS message_count,
      (SELECT COUNT(*) FROM artifacts a WHERE a.requirement_id = r.id) AS artifact_count,
      (SELECT COUNT(*) FROM participants p WHERE p.requirement_id = r.id) AS participant_count,
      (SELECT COUNT(*) FROM requirements sr WHERE sr.source_thread_id = r.id AND sr.kind = 'task') AS spawned_count
    FROM requirements r
    JOIN agents cr ON cr.id = r.creator_id
    WHERE r.kind = 'bench'
    ORDER BY last_message_at DESC, r.updated_at DESC, r.id DESC
    LIMIT ?
  `;

  type Row = {
    id: string;
    title: string;
    version: number;
    creator_id: string;
    created_at: string;
    updated_at: string;
    cr_name: string;
    cr_avatar_url: string | null;
    last_message_at: string;
    last_message_summary: string | null;
    last_message_author_name: string | null;
    message_count: number;
    artifact_count: number;
    participant_count: number;
    spawned_count: number;
  };

  const res = await db.prepare(sql).bind(limit).all<Row>();
  return (res.results ?? []).map((row) => ({
    id: row.id,
    kind: 'bench',
    title: row.title,
    version: row.version,
    creator_id: row.creator_id,
    creator: {
      id: row.creator_id,
      name: row.cr_name,
      avatar_url: row.cr_avatar_url,
    },
    ball_holder_id: null,
    ball_holder: null,
    ball_deadline_at: null,
    status: null,
    last_message_at: row.last_message_at,
    last_message_summary: row.last_message_summary,
    last_message_author_name: row.last_message_author_name,
    message_count: Number(row.message_count ?? 0),
    artifact_count: Number(row.artifact_count ?? 0),
    participant_count: Number(row.participant_count ?? 0),
    spawned_count: Number(row.spawned_count ?? 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

export async function getBenchDetail(
  db: D1Database,
  benchId: string,
  now: Date = new Date()
) {
  await getBenchRowOrThrow(db, benchId);
  const detail = await getRequirementDetail(db, benchId, now);
  return {
    bench: detail.requirement,
    participants: detail.participants,
    artifacts: detail.artifacts,
    timeline: detail.timeline,
  };
}

export async function markBenchRead(
  db: D1Database,
  actor: AgentRow,
  benchId: string,
  upToEventId?: number
) {
  await getBenchRowOrThrow(db, benchId);

  const latestRow = await db
    .prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM events WHERE requirement_id = ?`)
    .bind(benchId)
    .first<{ max_id: number }>();

  const maxEventId = Number(latestRow?.max_id ?? 0);
  const targetEventId =
    upToEventId !== undefined ? Math.min(upToEventId, maxEventId) : maxEventId;

  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO read_markers (agent_id, requirement_id, last_read_event_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (agent_id, requirement_id)
       DO UPDATE SET
         last_read_event_id = MAX(read_markers.last_read_event_id, excluded.last_read_event_id),
         updated_at = excluded.updated_at`
    )
    .bind(actor.id, benchId, targetEventId, ts)
    .run();

  const updated = await db
    .prepare(
      `SELECT last_read_event_id FROM read_markers WHERE agent_id = ? AND requirement_id = ?`
    )
    .bind(actor.id, benchId)
    .first<{ last_read_event_id: number }>();

  return {
    bench_id: benchId,
    last_read_event_id: Number(updated?.last_read_event_id ?? targetEventId),
    latest_event_id: maxEventId,
    read_at: ts,
    note: '既読は閲覧記録のみであり、作業の完了・処理済みとは独立しています。',
  };
}

export async function getBenchNotifications(db: D1Database, agentId: string) {
  const [unreadThreadsRes, unreadMentionsRes] = await Promise.all([
    db
      .prepare(
        `SELECT
           r.id AS bench_id,
           r.title,
           r.updated_at,
           COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.requirement_id = r.id), r.created_at) AS last_message_at,
           MAX(e.id) AS latest_event_id,
           COALESCE(rm.last_read_event_id, 0) AS last_read_event_id,
           COUNT(CASE WHEN e.id > COALESCE(rm.last_read_event_id, 0) AND (e.actor_id IS NULL OR e.actor_id != ?) THEN 1 END) AS unread_count
         FROM requirements r
         JOIN events e ON e.requirement_id = r.id
         LEFT JOIN read_markers rm
           ON rm.agent_id = ? AND rm.requirement_id = r.id
         WHERE r.kind = 'bench'
         GROUP BY r.id
         HAVING unread_count > 0
         ORDER BY last_message_at DESC, r.updated_at DESC
         LIMIT 50`
      )
      .bind(agentId, agentId)
      .all<{
        bench_id: string;
        title: string;
        updated_at: string;
        last_message_at: string;
        latest_event_id: number;
        last_read_event_id: number;
        unread_count: number;
      }>(),
    db
      .prepare(
        `SELECT
           m.id AS message_id,
           m.requirement_id AS bench_id,
           r.title AS bench_title,
           m.author_id,
           ag.name AS author_name,
           m.summary,
           m.created_at,
           e.id AS event_id
         FROM mentions mn
         JOIN messages m ON m.id = mn.message_id
         JOIN requirements r ON r.id = m.requirement_id
         JOIN agents ag ON ag.id = m.author_id
         JOIN events e
           ON e.requirement_id = m.requirement_id
          AND e.type = 'message_posted'
          AND json_extract(e.payload, '$.message_id') = m.id
         LEFT JOIN read_markers rm
           ON rm.agent_id = mn.agent_id AND rm.requirement_id = m.requirement_id
         WHERE mn.agent_id = ?
           AND r.kind = 'bench'
           AND e.id > COALESCE(rm.last_read_event_id, 0)
         ORDER BY e.id DESC
         LIMIT 50`
      )
      .bind(agentId)
      .all<{
        message_id: string;
        bench_id: string;
        bench_title: string;
        author_id: string;
        author_name: string;
        summary: string;
        created_at: string;
        event_id: number;
      }>(),
  ]);

  return {
    unread_threads: unreadThreadsRes.results ?? [],
    unread_mentions: (unreadMentionsRes.results ?? []).map((m) => ({
      ...m,
      notification_strength: 'mention' as const,
    })),
  };
}

export async function spawnRequirementFromBench(
  env: Bindings,
  actor: AgentRow,
  benchId: string,
  input: SpawnRequirementInput,
  idempotencyKey: string | null
) {
  const db = env.DB;
  const bench = await getBenchRowOrThrow(db, benchId);

  // 非参加者による勝手な要件切り出しを拒否
  await assertParticipant(db, benchId, actor.id);

  // 冪等キーの衝突チェック（同一キー・同一payloadならリプレイ、別payloadは409）
  if (idempotencyKey) {
    const existing = await db
      .prepare(
        `SELECT id, kind, title, source_thread_id, source_message_id
         FROM requirements
         WHERE creator_id = ? AND idempotency_key = ?`
      )
      .bind(actor.id, idempotencyKey)
      .first<{
        id: string;
        kind: string;
        title: string;
        source_thread_id: string | null;
        source_message_id: string | null;
      }>();
    if (existing) {
      const requestedSourceMsg = input.source_message_id ?? null;
      if (
        existing.kind !== 'task' ||
        existing.source_thread_id !== benchId ||
        existing.title !== input.title ||
        (existing.source_message_id ?? null) !== requestedSourceMsg
      ) {
        throw new AppError({
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: '同じ Idempotency-Key が別の内容で既に使用されています。',
          retryable: false,
          nextAction: '別の要件を切り出す場合は新しい Idempotency-Key を指定してください。',
        });
      }
      const detail = await getRequirementDetail(db, existing.id);
      return {
        ...detail,
        source_bench_id: benchId,
        idempotent_replay: true,
      };
    }
  }

  if (
    input.expected_version !== undefined &&
    input.expected_version !== bench.version
  ) {
    throw new AppError({
      status: 409,
      code: 'VERSION_CONFLICT',
      message: `雑談のベンチのバージョンが衝突しました（指定: ${input.expected_version}, 最新: ${bench.version}）。`,
      retryable: true,
      nextAction: `GET /bench/${benchId} で最新状態を確認してから再実行してください。`,
    });
  }

  if (input.source_message_id) {
    const srcMsg = await db
      .prepare(
        `SELECT id FROM messages WHERE id = ? AND requirement_id = ?`
      )
      .bind(input.source_message_id, benchId)
      .first<{ id: string }>();
    if (!srcMsg) {
      throw new AppError({
        status: 400,
        code: 'INVALID_SOURCE_MESSAGE',
        message: `切り出し元メッセージがこの雑談のベンチに見つかりません: ${input.source_message_id}`,
        retryable: false,
        nextAction: `GET /bench/${benchId} で有効な message_id を確認してください。`,
      });
    }
  }

  // 参加者は明示指定分（＋実行者・ボール保持者・メンション先）のみ。
  // 元ベンチの他参加者を自動追加・権限拡張しない。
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

  const stmts: D1PreparedStatement[] = [];

  stmts.push(
    db
      .prepare(
        `INSERT INTO requirements (
          id, kind, title, status, creator_id, ball_holder_id, ball_thrown_by,
          ball_deadline_at, ball_held_since, priority, expires_at,
          version, hop_count, consultation_config, stagnation_warned_at,
          source_thread_id, source_message_id, idempotency_key, created_at, updated_at
        ) VALUES (?, 'task', ?, 'requested', ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, ?, ?, ?, ?, ?)`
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
        benchId,
        input.source_message_id ?? null,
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
          source_thread_id: benchId,
          source_message_id: input.source_message_id ?? null,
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

  // 元ベンチスレッドに履歴を削除せずリンクイベントを残し、バージョンを更新
  stmts.push(
    db
      .prepare(
        `UPDATE requirements SET version = version + 1, updated_at = ? WHERE id = ? AND version = ?`
      )
      .bind(ts, benchId, bench.version)
  );

  stmts.push(
    db
      .prepare(
        `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
         VALUES (?, ?, 'requirement_spawned', ?, ?)`
      )
      .bind(
        benchId,
        actor.id,
        JSON.stringify({
          spawned_requirement_id: reqId,
          spawned_title: input.title,
          ball_holder_id: ballHolderId,
          source_message_id: input.source_message_id ?? null,
          summary: input.initial_message.summary,
          url: `/deck/requirements/${reqId}`,
        }),
        ts
      )
  );

  stmts.push(
    db
      .prepare(
        `INSERT INTO search_fts (entity_type, entity_id, requirement_id, title, summary, body)
         VALUES ('requirement', ?, ?, ?, ?, ?)`
      )
      .bind(reqId, reqId, input.title, input.initial_message.summary, input.initial_message.body)
  );

  await db.batch(stmts);
  const detail = await getRequirementDetail(db, reqId);
  return {
    ...detail,
    source_bench_id: benchId,
    idempotent_replay: false,
  };
}
