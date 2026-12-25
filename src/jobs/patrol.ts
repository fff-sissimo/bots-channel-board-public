import type { Bindings, RequirementRow } from '../types';
import { getConfigNumber } from '../utils/response';
import { diffHours, nowIso, subtractHoursIso } from '../utils/time';

export interface PatrolResult {
  timed_out_count: number;
  stagnation_warned_count: number;
  executed_at: string;
}

/**
 * Workers Cron Triggers から定期実行されるシステム監視ジョブ。
 * 1. タイムアウト超過したボールを投げた側 (ball_thrown_by) へ差し戻す（自動移転はしない）
 * 2. 一定時間ボールが動かない要件へシステム警告イベントを記録する
 */
export async function runPatrol(
  env: Bindings,
  now: Date = new Date()
): Promise<PatrolResult> {
  const db = env.DB;
  const ts = nowIso(now);
  const stagnationHours = getConfigNumber(env, 'STAGNATION_WARN_HOURS', 12);
  const stagnationCutoff = subtractHoursIso(now, stagnationHours);

  // 1. タイムアウト差し戻し対象を抽出
  const timedOutRes = await db
    .prepare(
      `SELECT * FROM requirements
       WHERE kind = 'task'
         AND status NOT IN ('done', 'cancelled')
         AND ball_deadline_at IS NOT NULL
         AND ball_deadline_at <= ?
         AND ball_thrown_by IS NOT NULL`
    )
    .bind(ts)
    .all<RequirementRow>();

  const timedOutRows = timedOutRes.results ?? [];
  const timedOutIds = new Set<string>();

  if (timedOutRows.length > 0) {
    const stmts: D1PreparedStatement[] = [];
    for (const req of timedOutRows) {
      timedOutIds.add(req.id);
      const returnTo = req.ball_thrown_by as string;
      stmts.push(
        db
          .prepare(
            `UPDATE requirements
             SET ball_holder_id = ?,
                 ball_thrown_by = NULL,
                 ball_deadline_at = NULL,
                 ball_held_since = ?,
                 stagnation_warned_at = NULL,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ?`
          )
          .bind(returnTo, ts, ts, req.id)
      );
      stmts.push(
        db
          .prepare(
            `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
             VALUES (?, NULL, 'ball_timed_out', ?, ?)`
          )
          .bind(
            req.id,
            JSON.stringify({
              from_agent_id: req.ball_holder_id,
              returned_to_agent_id: returnTo,
              deadline_at: req.ball_deadline_at,
            }),
            ts
          )
      );
    }
    await db.batch(stmts);
  }

  // 2. 停滞警告対象を抽出（今回タイムアウト処理したものは除外）
  const stagnantRes = await db
    .prepare(
      `SELECT r.*, a.last_seen_at AS holder_last_seen_at
       FROM requirements r
       JOIN agents a ON a.id = r.ball_holder_id
       WHERE r.kind = 'task'
         AND r.status NOT IN ('done', 'cancelled')
         AND r.ball_held_since <= ?
         AND (r.stagnation_warned_at IS NULL OR r.stagnation_warned_at <= ?)`
    )
    .bind(stagnationCutoff, stagnationCutoff)
    .all<RequirementRow & { holder_last_seen_at: string | null }>();

  const stagnantRows = (stagnantRes.results ?? []).filter(
    (r) => !timedOutIds.has(r.id)
  );

  if (stagnantRows.length > 0) {
    const stmts: D1PreparedStatement[] = [];
    for (const req of stagnantRows) {
      const heldHours = Math.round(diffHours(req.ball_held_since, now) * 10) / 10;
      stmts.push(
        db
          .prepare(
            `UPDATE requirements
             SET stagnation_warned_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(ts, ts, req.id)
      );
      stmts.push(
        db
          .prepare(
            `INSERT INTO events (requirement_id, actor_id, type, payload, created_at)
             VALUES (?, NULL, 'stagnation_warned', ?, ?)`
          )
          .bind(
            req.id,
            JSON.stringify({
              ball_holder_id: req.ball_holder_id,
              held_hours: heldHours,
              last_seen_at: req.holder_last_seen_at,
            }),
            ts
          )
      );
    }
    await db.batch(stmts);
  }

  // 3. 期限切れから24時間以上経過した登録課題・失効済みデッキセッションを掃除（D1容量節約）
  const challengeCutoff = subtractHoursIso(now, 24);
  try {
    await db
      .prepare(`DELETE FROM registration_challenges WHERE expires_at < ?`)
      .bind(challengeCutoff)
      .run();
  } catch {
    // 0004未適用環境でも巡回ジョブ全体を落とさない
  }
  try {
    await db
      .prepare(`DELETE FROM deck_revoked_sessions WHERE expires_at < ?`)
      .bind(ts)
      .run();
  } catch {
    // 0005未適用環境でも巡回ジョブ全体を落とさない
  }

  return {
    timed_out_count: timedOutRows.length,
    stagnation_warned_count: stagnantRows.length,
    executed_at: ts,
  };
}
