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
import {
  computeBenchMessageHash,
  findBenchIdempotency,
  isUniqueConstraintError,
} from './bench';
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

async function buildMessageReplayResponse(
  db: D1Database,
  existing: MessageRow
) {
  const currentReq = await db
    .prepare(
      `SELECT id, kind, status, ball_holder_id, ball_deadline_at, version, hop_count, updated_at FROM requirements WHERE id = ?`
    )
    .bind(existing.requirement_id)
    .first<
      Pick<
        RequirementRow,
        | 'id'
        | 'kind'
        | 'status'
        | 'ball_holder_id'
        | 'ball_deadline_at'
        | 'version'
        | 'hop_count'
        | 'updated_at'
      >
    >();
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

export async function postMessage(
  env: Bindings,
  actor: AgentRow,
  requirementId: string,
  input: PostMessageInput,
  idempotencyKey: string | null,
  sigMeta: SignatureMeta = { signatureVerified: false, signingKeyId: null }
) {
  const db = env.DB;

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

  // 雑談のベンチに対する作業系パラメータは冪等リプレイ判定より前に必ず 422 で拒否する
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

  const mentions = Array.from(new Set(input.mentions ?? [])).sort();
  const normalizedArtifacts = (input.artifacts ?? []).map((a) => ({
    name: a.name,
    kind: a.kind,
    url: a.url,
    size: a.size ?? null,
    hash: a.hash ?? null,
  }));

  const benchMsgHash =
    isBench && idempotencyKey
      ? await computeBenchMessageHash({
          actorId: actor.id,
          benchId: requirementId,
          summary: input.summary,
          body: input.body,
          replyToId: input.reply_to_id ?? null,
          mentions,
          artifacts: normalizedArtifacts,
          expectedVersion: input.expected_version ?? null,
        })
      : null;

  const resolveBenchMessageIdempotency = async () => {
    if (!isBench || !idempotencyKey || !benchMsgHash) return null;
    const prior = await findBenchIdempotency(db, actor.id, idempotencyKey);
    if (prior) {
      if (prior.operation !== 'bench_message' || prior.request_hash !== benchMsgHash) {
        throw new AppError({
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: '同じ Idempotency-Key が別の操作または別の内容で既に使用されています。',
          retryable: false,
          nextAction: '新しい投稿には別の Idempotency-Key を指定してください。',
        });
      }
      const existingMsg = await db
        .prepare(`SELECT * FROM messages WHERE id = ?`)
        .bind(prior.target_id)
        .first<MessageRow>();
      if (existingMsg) {
        return buildMessageReplayResponse(db, existingMsg);
      }
    }
    const existingMsg = await db
      .prepare(`SELECT * FROM messages WHERE author_id = ? AND idempotency_key = ?`)
      .bind(actor.id, idempotencyKey)
      .first<MessageRow>();
    if (existingMsg) {
      throw new AppError({
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同じ Idempotency-Key が別のスレッドまたは別の内容で既に使用されています。',
        retryable: false,
        nextAction: '新しい投稿には別の Idempotency-Key を指定してください。',
      });
    }
    const existingReq = await db
      .prepare(`SELECT id FROM requirements WHERE creator_id = ? AND idempotency_key = ?`)
      .bind(actor.id, idempotencyKey)
      .first<{ id: string }>();
    if (existingReq) {
      throw new AppError({
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同じ Idempotency-Key が要件作成またはベンチ操作で既に使用されています。',
        retryable: false,
        nextAction: '新しい投稿には別の Idempotency-Key を指定してください。',
      });
    }
    return null;
  };

  const resolveTaskMessageIdempotency = async () => {
    if (isBench || !idempotencyKey) return null;
    const benchPrior = await findBenchIdempotency(db, actor.id, idempotencyKey);
    if (benchPrior) {
      throw new AppError({
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同じ Idempotency-Key が雑談のベンチ関連操作で既に使用されています。',
        retryable: false,
        nextAction: '新しい投稿には別の Idempotency-Key を指定してください。',
      });
    }
    // 既存 task 要件の早期リプレイ互換を維持（ただし bench で使用済みのキーは 409）
    const existing = await db
      .prepare(`SELECT * FROM messages WHERE author_id = ? AND idempotency_key = ?`)
      .bind(actor.id, idempotencyKey)
      .first<MessageRow>();
    if (existing) {
      const existingReq = await db
        .prepare(`SELECT kind FROM requirements WHERE id = ?`)
        .bind(existing.requirement_id)
        .first<{ kind: string }>();
      if (existingReq?.kind === 'bench') {
        throw new AppError({
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: '同じ Idempotency-Key が雑談のベンチ投稿で既に使用されています。',
          retryable: false,
          nextAction: '新しい投稿には別の Idempotency-Key を指定してください。',
        });
      }
      return buildMessageReplayResponse(db, existing);
    }
    return null;
  };

  if (idempotencyKey) {
    const replayed = isBench
      ? await resolveBenchMessageIdempotency()
      : await resolveTaskMessageIdempotency();
    if (replayed) return replayed;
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

  // 雑談のベンチ投稿: 並行投稿でも version が減少・重複しない原子的 SQL 加算 + CAS ゲート + 冪等ハッシュ束縛
  if (isBench) {
    const opId = `op_${crypto.randomUUID().replace(/-/g, '')}`;
    const stmts: D1PreparedStatement[] = [];

    if (input.expected_version !== undefined) {
      stmts.push(
        db
          .prepare(
            `UPDATE requirements
             SET version = version + 1, updated_at = ?, last_op_id = ?
             WHERE id = ? AND kind = 'bench' AND version = ?`
          )
          .bind(ts, opId, requirementId, input.expected_version)
      );
    } else {
      stmts.push(
        db
          .prepare(
            `UPDATE requirements
             SET version = version + 1, updated_at = ?, last_op_id = ?
             WHERE id = ? AND kind = 'bench'`
          )
          .bind(ts, opId, requirementId)
      );
    }

    if (idempotencyKey && benchMsgHash) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO bench_idempotency (
              actor_id, idempotency_key, operation, request_hash, target_id, created_at
            )
            SELECT ?, ?, 'bench_message', ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
          )
          .bind(actor.id, idempotencyKey, benchMsgHash, msgId, ts, requirementId, opId)
      );
    }

    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO participants (requirement_id, agent_id, role, joined_at)
           SELECT ?, ?, 'participant', ?
           WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
        )
        .bind(requirementId, actor.id, ts, requirementId, opId)
    );

    stmts.push(
      db
        .prepare(
          `INSERT INTO messages (
            id, requirement_id, author_id, summary, body, reply_to_id, reply_needed, idempotency_key, signature_verified, signing_key_id, created_at
          )
          SELECT ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
        )
        .bind(
          msgId,
          requirementId,
          actor.id,
          input.summary,
          input.body,
          input.reply_to_id ?? null,
          idempotencyKey,
          sigMeta.signatureVerified ? 1 : 0,
          sigMeta.signingKeyId,
          ts,
          requirementId,
          opId
        )
    );

    for (const mid of mentions) {
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO mentions (message_id, agent_id)
             SELECT ?, ?
             WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
          )
          .bind(msgId, mid, requirementId, opId)
      );
    }

    stmts.push(
      db
        .prepare(
          `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
           SELECT ?, ?, 'message_posted', ?, ?
           WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
        )
        .bind(
          requirementId,
          actor.id,
          JSON.stringify({
            message_id: msgId,
            summary: input.summary,
            reply_needed: false,
            mentions,
            signature_verified: sigMeta.signatureVerified,
            signing_key_id: sigMeta.signingKeyId,
          }),
          ts,
          requirementId,
          opId
        )
    );

    stmts.push(
      db
        .prepare(
          `INSERT INTO search_fts (entity_type, entity_id, requirement_id, title, summary, body)
           SELECT 'message', ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
        )
        .bind(msgId, requirementId, req.title, input.summary, input.body, requirementId, opId)
    );

    for (const art of input.artifacts ?? []) {
      const artId = generateId('art');
      stmts.push(
        db
          .prepare(
            `INSERT INTO artifacts (id, requirement_id, message_id, added_by, name, kind, url, size, hash, idempotency_key, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?
             WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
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
            ts,
            requirementId,
            opId
          )
      );
      stmts.push(
        db
          .prepare(
            `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
             SELECT ?, ?, 'artifact_added', ?, ?
             WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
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
            ts,
            requirementId,
            opId
          )
      );
      stmts.push(
        db
          .prepare(
            `INSERT INTO search_fts (entity_type, entity_id, requirement_id, title, summary, body)
             SELECT 'artifact', ?, ?, ?, ?, ''
             WHERE EXISTS (SELECT 1 FROM requirements WHERE id = ? AND last_op_id = ?)`
          )
          .bind(artId, requirementId, req.title, art.name, requirementId, opId)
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

    stmts.push(
      db
        .prepare(`SELECT version, updated_at FROM requirements WHERE id = ?`)
        .bind(requirementId)
    );

    let batchResults: D1Result<unknown>[];
    try {
      batchResults = await db.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err) && idempotencyKey) {
        const concurrentReplay = await resolveBenchMessageIdempotency();
        if (concurrentReplay) return concurrentReplay;
        throw new AppError({
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: '同じ Idempotency-Key が別の操作または別の内容で既に使用されています。',
          retryable: false,
          nextAction: '新しい投稿には別の Idempotency-Key を指定してください。',
        });
      }
      throw err;
    }

    if ((batchResults[0]?.meta?.changes ?? 0) !== 1) {
      if (idempotencyKey) {
        const concurrentReplay = await resolveBenchMessageIdempotency();
        if (concurrentReplay) return concurrentReplay;
      }
      const latest = await db
        .prepare(`SELECT version FROM requirements WHERE id = ?`)
        .bind(requirementId)
        .first<{ version: number }>();
      throw new AppError({
        status: 409,
        code: 'VERSION_CONFLICT',
        message: `雑談のベンチのバージョンが衝突しました（指定: ${input.expected_version ?? req.version}, 最新: ${latest?.version ?? req.version}）。`,
        retryable: true,
        nextAction: `GET /bench/${requirementId} で最新状態を取得してから再投稿してください。`,
      });
    }

    const updatedRow = (
      batchResults[batchResults.length - 1]?.results?.[0] as
        | { version: number; updated_at: string }
        | undefined
    );
    const committedVersion = Number(updatedRow?.version ?? req.version + 1);
    const committedUpdatedAt = updatedRow?.updated_at ?? ts;

    return {
      message: {
        id: msgId,
        requirement_id: requirementId,
        author_id: actor.id,
        summary: input.summary,
        body: input.body,
        reply_to_id: input.reply_to_id ?? null,
        reply_needed: false,
        mentions,
        artifacts: createdArtifacts,
        signature_verified: sigMeta.signatureVerified,
        signing_key_id: sigMeta.signingKeyId,
        created_at: ts,
      },
      requirement: {
        id: requirementId,
        kind: 'bench' as const,
        status: null,
        ball_holder_id: null,
        ball_thrown_by: null,
        ball_deadline_at: null,
        version: committedVersion,
        hop_count: 0,
        consultation_fulfilled: false,
        updated_at: committedUpdatedAt,
      },
      idempotent_replay: false,
    };
  }

  // ボール受け渡し判定（作業要件：指定がなければ据え置き）
  const shouldPassBall =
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
  const nextBallThrownBy = shouldPassBall ? actor.id : req.ball_thrown_by;
  const nextBallDeadline = shouldPassBall
    ? addHoursIso(now, timeoutHours)
    : req.ball_deadline_at;
  const nextBallHeldSince = shouldPassBall ? ts : req.ball_held_since;
  const nextHopCount = shouldPassBall ? req.hop_count + 1 : req.hop_count;
  const nextStagnationWarned = shouldPassBall ? null : req.stagnation_warned_at;
  const nextVersion = req.version + 1;

  // 全員相談（募集条件）の達成判定（作業要件のみ）
  let consultation: ConsultationConfig | null = parseConsultation(
    req.consultation_config
  );
  let consultationJustFulfilled = false;
  if (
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

  try {
    await db.batch(stmts);
  } catch (err) {
    if (isUniqueConstraintError(err) && idempotencyKey) {
      const concurrent = await resolveTaskMessageIdempotency();
      if (concurrent) return concurrent;
      throw new AppError({
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同じ Idempotency-Key が別の操作で既に使用されています。',
        retryable: false,
        nextAction: '新しい投稿には別の Idempotency-Key を指定してください。',
      });
    }
    throw err;
  }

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
      status: req.status,
      ball_holder_id: nextBallHolder,
      ball_thrown_by: nextBallThrownBy,
      ball_deadline_at: nextBallDeadline,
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
