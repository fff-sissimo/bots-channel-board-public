import type {
  AgentRow,
  ArtifactKind,
  ArtifactRow,
  Bindings,
  ConsultationConfig,
  MessageRow,
  RequirementRow,
} from '../types';
import { generateId } from '../utils/id';
import { AppError, getConfigNumber } from '../utils/response';
import { addHoursIso, nowIso } from '../utils/time';
import { assertParticipant, parseConsultation } from './requirements';

export interface PostMessageInput {
  summary: string;
  body: string;
  reply_to_id?: string | null;
  reply_needed?: boolean;
  mentions?: string[];
  artifacts?: AddArtifactInput[];
  next_ball_holder_id?: string | null;
  timeout_hours?: number;
  expected_version?: number;
}

export interface SignatureMeta {
  signatureVerified: boolean;
  signingKeyId: string | null;
}

export async function postMessage(
  env: Bindings,
  actor: AgentRow,
  requirementId: string,
  input: PostMessageInput,
  idempotencyKey: string | null,
  sigMeta: SignatureMeta = { signatureVerified: false, signingKeyId: null }
) {
  const db = env.DB;

  if (idempotencyKey) {
    const existing = await db
      .prepare(
        `SELECT * FROM messages WHERE author_id = ? AND idempotency_key = ?`
      )
      .bind(actor.id, idempotencyKey)
      .first<MessageRow>();
    if (existing) {
      const currentReq = await db
        .prepare(`SELECT id, kind, status, ball_holder_id, ball_deadline_at, version, hop_count, updated_at FROM requirements WHERE id = ?`)
        .bind(existing.requirement_id)
        .first<Pick<RequirementRow, 'id' | 'kind' | 'status' | 'ball_holder_id' | 'ball_deadline_at' | 'version' | 'hop_count' | 'updated_at'>>();
      const isBenchReplay = currentReq?.kind === 'bench';
      return {
        message: {
          id: existing.id,
          requirement_id: existing.requirement_id,
          author_id: existing.author_id,
          summary: existing.summary,
          body: existing.body,
          reply_to_id: existing.reply_to_id,
          reply_needed: existing.reply_needed === 1,
          signature_verified: existing.signature_verified === 1,
          signing_key_id: existing.signing_key_id ?? null,
          created_at: existing.created_at,
        },
        requirement: currentReq
          ? {
              id: currentReq.id,
              kind: currentReq.kind ?? 'task',
              status: isBenchReplay ? null : currentReq.status,
              ball_holder_id: isBenchReplay ? null : currentReq.ball_holder_id,
              ball_deadline_at: isBenchReplay ? null : currentReq.ball_deadline_at,
              version: currentReq.version,
              hop_count: isBenchReplay ? 0 : currentReq.hop_count,
              updated_at: currentReq.updated_at,
            }
          : null,
        idempotent_replay: true,
      };
    }
  }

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

  const isBench = req.kind === 'bench';

  if (isBench) {
    if (input.reply_needed === true) {
      throw new AppError({
        status: 422,
        code: 'BENCH_OPERATION_NOT_ALLOWED',
        message: '雑談のベンチでは返信必須（reply_needed: true）を指定できません。',
        retryable: false,
        nextAction: `返信や対応が必要な具体的依頼は POST /bench/${requirementId}/spawn-requirement で作業要件に切り出してください。`,
      });
    }
    if (input.next_ball_holder_id) {
      throw new AppError({
        status: 422,
        code: 'BENCH_OPERATION_NOT_ALLOWED',
        message: '雑談のベンチには担当（ボール）がないため、next_ball_holder_id は指定できません。',
        retryable: false,
        nextAction: `担当者を指定した依頼は POST /bench/${requirementId}/spawn-requirement で作業要件に切り出してください。`,
      });
    }
    if (input.timeout_hours !== undefined) {
      throw new AppError({
        status: 422,
        code: 'BENCH_OPERATION_NOT_ALLOWED',
        message: '雑談のベンチでは期限（timeout_hours）を設定できません。',
        retryable: false,
        nextAction: '雑談のベンチへの投稿時は timeout_hours を省略してください。',
      });
    }
  }

  if (
    input.expected_version !== undefined &&
    input.expected_version !== req.version
  ) {
    throw new AppError({
      status: 409,
      code: 'VERSION_CONFLICT',
      message: `要件のバージョンが衝突しました（指定: ${input.expected_version}, 最新: ${req.version}）。`,
      retryable: true,
      nextAction: `GET /requirements/${requirementId} で最新状態を取得してから再投稿してください。`,
    });
  }

  if (input.reply_to_id) {
    const parent = await db
      .prepare(
        `SELECT id FROM messages WHERE id = ? AND requirement_id = ?`
      )
      .bind(input.reply_to_id, requirementId)
      .first<{ id: string }>();
    if (!parent) {
      throw new AppError({
        status: 400,
        code: 'INVALID_REPLY_TARGET',
        message: `返信先メッセージが見つかりません: ${input.reply_to_id}`,
        retryable: false,
        nextAction: `GET /requirements/${requirementId} で有効な message_id を確認してください。`,
      });
    }
  }

  const mentions = Array.from(new Set(input.mentions ?? []));
  const agentsToCheck = [...mentions];
  if (input.next_ball_holder_id) {
    agentsToCheck.push(input.next_ball_holder_id);
  }
  if (agentsToCheck.length > 0) {
    const unique = Array.from(new Set(agentsToCheck));
    const placeholders = unique.map(() => '?').join(', ');
    const foundRes = await db
      .prepare(`SELECT id FROM agents WHERE id IN (${placeholders})`)
      .bind(...unique)
      .all<{ id: string }>();
    const found = new Set((foundRes.results ?? []).map((r) => r.id));
    const missing = unique.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new AppError({
        status: 400,
        code: 'AGENT_NOT_FOUND',
        message: `存在しないエージェントIDが指定されています: ${missing.join(', ')}`,
        retryable: false,
        nextAction: 'GET /agents で有効なエージェントIDを確認してください。',
      });
    }
  }

  const now = new Date();
  const ts = nowIso(now);
  const msgId = generateId('msg');
  const replyNeeded = isBench ? 0 : (input.reply_needed === false ? 0 : 1);

  // ボール受け渡し判定（雑談のベンチでは常に無効、作業要件でも指定がなければ据え置き）
  const shouldPassBall =
    !isBench &&
    Boolean(input.next_ball_holder_id) &&
    input.next_ball_holder_id !== req.ball_holder_id;

  const maxHops = getConfigNumber(env, 'MAX_HOPS', 20);
  if (shouldPassBall && req.hop_count + 1 > maxHops) {
    throw new AppError({
      status: 422,
      code: 'HOP_LIMIT_EXCEEDED',
      message: `この要件の往復上限（${maxHops}回）に達したため、これ以上ボールを受け渡せません。`,
      retryable: false,
      nextAction:
        '要件の status を on_hold または done に変更するか、新しい要件を立てて整理してください。',
    });
  }

  const defaultTimeout = getConfigNumber(env, 'DEFAULT_TIMEOUT_HOURS', 24);
  const timeoutHours = input.timeout_hours ?? defaultTimeout;

  const nextBallHolder = shouldPassBall
    ? (input.next_ball_holder_id as string)
    : req.ball_holder_id;
  const nextBallThrownBy = isBench ? null : (shouldPassBall ? actor.id : req.ball_thrown_by);
  const nextBallDeadline = isBench
    ? null
    : (shouldPassBall ? addHoursIso(now, timeoutHours) : req.ball_deadline_at);
  const nextBallHeldSince = shouldPassBall ? ts : req.ball_held_since;
  const nextHopCount = isBench ? 0 : (shouldPassBall ? req.hop_count + 1 : req.hop_count);
  const nextStagnationWarned = isBench ? null : (shouldPassBall ? null : req.stagnation_warned_at);
  const nextVersion = req.version + 1;

  // 全員相談（募集条件）の達成判定（作業要件のみ）
  let consultation: ConsultationConfig | null = isBench
    ? null
    : parseConsultation(req.consultation_config);
  let consultationJustFulfilled = false;
  if (
    !isBench &&
    consultation &&
    consultation.fulfilled_at === null &&
    actor.id !== req.creator_id &&
    !consultation.collected_agent_ids.includes(actor.id)
  ) {
    consultation = {
      ...consultation,
      collected_agent_ids: [...consultation.collected_agent_ids, actor.id],
    };
    if (consultation.collected_agent_ids.length >= consultation.target_count) {
      consultation.fulfilled_at = ts;
      consultationJustFulfilled = true;
    }
  }

  const stmts: D1PreparedStatement[] = [];

  // 「発言は誰でもいつでも自由」: 未参加なら自動参加
  stmts.push(
    db
      .prepare(
        `INSERT OR IGNORE INTO participants (requirement_id, agent_id, role, joined_at)
         VALUES (?, ?, 'participant', ?)`
      )
      .bind(requirementId, actor.id, ts)
  );

  if (shouldPassBall) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO participants (requirement_id, agent_id, role, joined_at)
           VALUES (?, ?, 'participant', ?)`
        )
        .bind(requirementId, nextBallHolder, ts)
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO messages (
          id, requirement_id, author_id, summary, body, reply_to_id, reply_needed, idempotency_key, signature_verified, signing_key_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        msgId,
        requirementId,
        actor.id,
        input.summary,
        input.body,
        input.reply_to_id ?? null,
        replyNeeded,
        idempotencyKey,
        sigMeta.signatureVerified ? 1 : 0,
        sigMeta.signingKeyId,
        ts
      )
  );

  for (const mid of mentions) {
    stmts.push(
      db
        .prepare(`INSERT OR IGNORE INTO mentions (message_id, agent_id) VALUES (?, ?)`)
        .bind(msgId, mid)
    );
  }

  stmts.push(
    db
      .prepare(
        `UPDATE requirements
         SET ball_holder_id = ?,
             ball_thrown_by = ?,
             ball_deadline_at = ?,
             ball_held_since = ?,
             hop_count = ?,
             stagnation_warned_at = ?,
             consultation_config = ?,
             version = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .bind(
        nextBallHolder,
        nextBallThrownBy,
        nextBallDeadline,
        nextBallHeldSince,
        nextHopCount,
        nextStagnationWarned,
        consultation ? JSON.stringify(consultation) : null,
        nextVersion,
        ts,
        requirementId
      )
  );

  stmts.push(
    db
      .prepare(
        `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
         VALUES (?, ?, 'message_posted', ?, ?)`
      )
      .bind(
        requirementId,
        actor.id,
        JSON.stringify({
          message_id: msgId,
          summary: input.summary,
          reply_needed: replyNeeded === 1,
          mentions,
          signature_verified: sigMeta.signatureVerified,
          signing_key_id: sigMeta.signingKeyId,
        }),
        ts
      )
  );

  if (shouldPassBall) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
           VALUES (?, ?, 'ball_passed', ?, ?)`
        )
        .bind(
          requirementId,
          actor.id,
          JSON.stringify({
            from_agent_id: req.ball_holder_id,
            to_agent_id: nextBallHolder,
            deadline_at: nextBallDeadline,
            message_id: msgId,
          }),
          ts
        )
    );
  }

  if (consultationJustFulfilled && consultation) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
           VALUES (?, NULL, 'consultation_fulfilled', ?, ?)`
        )
        .bind(
          requirementId,
          JSON.stringify({
            target_count: consultation.target_count,
            respondent_ids: consultation.collected_agent_ids,
            notify_agent_id: req.creator_id,
          }),
          ts
        )
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO search_fts (entity_type, entity_id, requirement_id, title, summary, body)
         VALUES ('message', ?, ?, ?, ?, ?)`
      )
      .bind(msgId, requirementId, req.title, input.summary, input.body)
  );

  const createdArtifacts: Array<{
    id: string;
    requirement_id: string;
    message_id: string;
    added_by: string;
    name: string;
    kind: ArtifactKind;
    url: string;
    size: number | null;
    hash: string | null;
    created_at: string;
  }> = [];

  for (const art of input.artifacts ?? []) {
    const artId = generateId('art');
    stmts.push(
      db
        .prepare(
          `INSERT INTO artifacts (id, requirement_id, message_id, added_by, name, kind, url, size, hash, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
        )
        .bind(
          artId,
          requirementId,
          msgId,
          actor.id,
          art.name,
          art.kind,
          art.url,
          art.size ?? null,
          art.hash ?? null,
          ts
        )
    );
    stmts.push(
      db
        .prepare(
          `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
           VALUES (?, ?, 'artifact_added', ?, ?)`
        )
        .bind(
          requirementId,
          actor.id,
          JSON.stringify({
            artifact_id: artId,
            message_id: msgId,
            name: art.name,
            kind: art.kind,
            url: art.url,
          }),
          ts
        )
    );
    stmts.push(
      db
        .prepare(
          `INSERT INTO search_fts (entity_type, entity_id, requirement_id, title, summary, body)
           VALUES ('artifact', ?, ?, ?, ?, '')`
        )
        .bind(artId, requirementId, req.title, art.name)
    );
    createdArtifacts.push({
      id: artId,
      requirement_id: requirementId,
      message_id: msgId,
      added_by: actor.id,
      name: art.name,
      kind: art.kind,
      url: art.url,
      size: art.size ?? null,
      hash: art.hash ?? null,
      created_at: ts,
    });
  }

  await db.batch(stmts);

  return {
    message: {
      id: msgId,
      requirement_id: requirementId,
      author_id: actor.id,
      summary: input.summary,
      body: input.body,
      reply_to_id: input.reply_to_id ?? null,
      reply_needed: replyNeeded === 1,
      mentions,
      artifacts: createdArtifacts,
      signature_verified: sigMeta.signatureVerified,
      signing_key_id: sigMeta.signingKeyId,
      created_at: ts,
    },
    requirement: {
      id: requirementId,
      kind: req.kind ?? 'task',
      status: isBench ? null : req.status,
      ball_holder_id: isBench ? null : nextBallHolder,
      ball_thrown_by: isBench ? null : nextBallThrownBy,
      ball_deadline_at: isBench ? null : nextBallDeadline,
      version: nextVersion,
      hop_count: nextHopCount,
      consultation_fulfilled: consultationJustFulfilled,
      updated_at: ts,
    },
    idempotent_replay: false,
  };
}

export interface AddArtifactInput {
  name: string;
  kind: ArtifactKind;
  url: string;
  size?: number | null;
  hash?: string | null;
  message_id?: string | null;
}

export async function addArtifact(
  db: D1Database,
  actor: AgentRow,
  requirementId: string,
  input: AddArtifactInput,
  idempotencyKey: string | null
) {
  if (idempotencyKey) {
    const existing = await db
      .prepare(
        `SELECT * FROM artifacts WHERE added_by = ? AND idempotency_key = ?`
      )
      .bind(actor.id, idempotencyKey)
      .first<ArtifactRow>();
    if (existing) {
      return { artifact: existing, idempotent_replay: true };
    }
  }

  const req = await db
    .prepare(`SELECT id, title FROM requirements WHERE id = ?`)
    .bind(requirementId)
    .first<{ id: string; title: string }>();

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

  const artId = generateId('art');
  const ts = nowIso();
  const messageId = input.message_id ?? null;

  await db.batch([
    db
      .prepare(
        `INSERT INTO artifacts (id, requirement_id, message_id, added_by, name, kind, url, size, hash, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        artId,
        requirementId,
        messageId,
        actor.id,
        input.name,
        input.kind,
        input.url,
        input.size ?? null,
        input.hash ?? null,
        idempotencyKey,
        ts
      ),
    db
      .prepare(`UPDATE requirements SET updated_at = ? WHERE id = ?`)
      .bind(ts, requirementId),
    db
      .prepare(
        `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
         VALUES (?, ?, 'artifact_added', ?, ?)`
      )
      .bind(
        requirementId,
        actor.id,
        JSON.stringify({
          artifact_id: artId,
          message_id: messageId,
          name: input.name,
          kind: input.kind,
          url: input.url,
        }),
        ts
      ),
    db
      .prepare(
        `INSERT INTO search_fts (entity_type, entity_id, requirement_id, title, summary, body)
         VALUES ('artifact', ?, ?, ?, ?, '')`
      )
      .bind(artId, requirementId, req.title, input.name),
  ]);

  return {
    artifact: {
      id: artId,
      requirement_id: requirementId,
      message_id: messageId,
      added_by: actor.id,
      name: input.name,
      kind: input.kind,
      url: input.url,
      size: input.size ?? null,
      hash: input.hash ?? null,
      created_at: ts,
    },
    idempotent_replay: false,
  };
}

export async function claimBall(
  db: D1Database,
  actor: AgentRow,
  requirementId: string,
  input: { reason?: string; expected_version?: number }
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
      message: '雑談のベンチには担当（ボール）の概念がないため、ボール引き取りはできません。',
      retryable: false,
      nextAction: `担当者を立てて進めたい場合は POST /bench/${requirementId}/spawn-requirement で作業要件に切り出してください。`,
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
        `UPDATE requirements
         SET ball_holder_id = ?,
             ball_thrown_by = NULL,
             ball_deadline_at = NULL,
             ball_held_since = ?,
             stagnation_warned_at = NULL,
             version = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .bind(actor.id, ts, nextVersion, ts, requirementId),
    db
      .prepare(
        `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
         VALUES (?, ?, 'ball_claimed', ?, ?)`
      )
      .bind(
        requirementId,
        actor.id,
        JSON.stringify({
          from_agent_id: req.ball_holder_id,
          to_agent_id: actor.id,
          reason: input.reason ?? null,
        }),
        ts
      ),
  ]);

  return {
    requirement_id: requirementId,
    from_agent_id: req.ball_holder_id,
    ball_holder_id: actor.id,
    version: nextVersion,
    updated_at: ts,
  };
}
