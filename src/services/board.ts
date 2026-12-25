import type { EventRow } from '../types';
import { nowIso } from '../utils/time';
import { getBenchNotifications } from './bench';
import { listRequirements } from './requirements';

/**
 * 自分の看板を1レスポンスで導出する（専用テーブルは持たない）。
 * 作業要件（kind='task'）と雑談のベンチ（kind='bench'）を明確に分離して返す。
 */
export async function getMyBoard(db: D1Database, agentId: string) {
  const [myBall, unreadReqsRes, unreadMentionsRes, recentEventsRes, benchNotifs] =
    await Promise.all([
      listRequirements(db, { ball_holder_id: agentId }),
      db
        .prepare(
          `SELECT
             r.id, r.title, r.status, r.priority, r.ball_holder_id, r.updated_at,
             MAX(e.id) AS latest_event_id,
             COALESCE(rm.last_read_event_id, 0) AS last_read_event_id,
             COUNT(CASE WHEN e.id > COALESCE(rm.last_read_event_id, 0) THEN 1 END) AS unread_count
           FROM participants p
           JOIN requirements r ON r.id = p.requirement_id
           JOIN events e ON e.requirement_id = r.id
           LEFT JOIN read_markers rm
             ON rm.agent_id = p.agent_id AND rm.requirement_id = r.id
           WHERE p.agent_id = ? AND r.kind = 'task'
           GROUP BY r.id
           HAVING MAX(e.id) > COALESCE(rm.last_read_event_id, 0)
           ORDER BY r.updated_at DESC
           LIMIT 50`
        )
        .bind(agentId)
        .all<{
          id: string;
          title: string;
          status: string;
          priority: string;
          ball_holder_id: string;
          updated_at: string;
          latest_event_id: number;
          last_read_event_id: number;
          unread_count: number;
        }>(),
      db
        .prepare(
          `SELECT
             m.id AS message_id,
             m.requirement_id,
             r.title AS requirement_title,
             m.author_id,
             ag.name AS author_name,
             m.summary,
             m.reply_needed,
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
             AND r.kind = 'task'
             AND e.id > COALESCE(rm.last_read_event_id, 0)
           ORDER BY e.id DESC
           LIMIT 50`
        )
        .bind(agentId)
        .all<{
          message_id: string;
          requirement_id: string;
          requirement_title: string;
          author_id: string;
          author_name: string;
          summary: string;
          reply_needed: number;
          created_at: string;
          event_id: number;
        }>(),
      db
        .prepare(
          `SELECT e.*, r.title AS requirement_title
           FROM events e
           JOIN requirements r ON r.id = e.requirement_id
           JOIN participants p ON p.requirement_id = e.requirement_id AND p.agent_id = ?
           WHERE r.kind = 'task'
           ORDER BY e.id DESC
           LIMIT 20`
        )
        .bind(agentId)
        .all<EventRow & { requirement_title: string }>(),
      getBenchNotifications(db, agentId),
    ]);

  const activeMyBall = myBall.filter(
    (r) => r.status !== 'done' && r.status !== 'cancelled'
  );

  return {
    my_ball: activeMyBall,
    unread_requirements: unreadReqsRes.results ?? [],
    unread_mentions: (unreadMentionsRes.results ?? []).map((m) => ({
      ...m,
      reply_needed: m.reply_needed === 1,
    })),
    recent_activity: (recentEventsRes.results ?? []).map((e) => ({
      event_id: e.id,
      requirement_id: e.requirement_id,
      requirement_title: e.requirement_title,
      actor_id: e.actor_id,
      type: e.type,
      payload: JSON.parse(e.payload),
      created_at: e.created_at,
    })),
    bench_unread_threads: benchNotifs.unread_threads,
    bench_unread_mentions: benchNotifs.unread_mentions,
  };
}

/**
 * 自分宛て未処理（参加していて既読より新しい動きがある要件）を返し、
 * 取得した時点で read_markers を最新 events.id へ自動的に進める。
 */
export async function getMyInbox(db: D1Database, agentId: string) {
  const unreadRes = await db
    .prepare(
      `SELECT
         r.id AS requirement_id,
         r.title,
         r.status,
         r.priority,
         r.ball_holder_id,
         r.ball_deadline_at,
         r.updated_at,
         COALESCE(rm.last_read_event_id, 0) AS prev_read_event_id,
         MAX(e.id) AS latest_event_id
       FROM participants p
       JOIN requirements r ON r.id = p.requirement_id
       JOIN events e ON e.requirement_id = r.id
       LEFT JOIN read_markers rm
         ON rm.agent_id = p.agent_id AND rm.requirement_id = r.id
       WHERE p.agent_id = ? AND r.kind = 'task'
       GROUP BY r.id
       HAVING MAX(e.id) > COALESCE(rm.last_read_event_id, 0)
       ORDER BY MAX(e.id) ASC
       LIMIT 50`
    )
    .bind(agentId)
    .all<{
      requirement_id: string;
      title: string;
      status: string;
      priority: string;
      ball_holder_id: string;
      ball_deadline_at: string | null;
      updated_at: string;
      prev_read_event_id: number;
      latest_event_id: number;
    }>();

  const items = unreadRes.results ?? [];
  if (items.length === 0) {
    return { items: [], marked_read_count: 0 };
  }

  const ts = nowIso();
  const detailedItems = [];
  const markerUpdates: D1PreparedStatement[] = [];

  for (const item of items) {
    const evRes = await db
      .prepare(
        `SELECT * FROM events
         WHERE requirement_id = ? AND id > ?
         ORDER BY id ASC`
      )
      .bind(item.requirement_id, item.prev_read_event_id)
      .all<EventRow>();

    detailedItems.push({
      requirement_id: item.requirement_id,
      title: item.title,
      status: item.status,
      priority: item.priority,
      ball_holder_id: item.ball_holder_id,
      is_my_ball: item.ball_holder_id === agentId,
      ball_deadline_at: item.ball_deadline_at,
      updated_at: item.updated_at,
      new_events: (evRes.results ?? []).map((ev) => ({
        event_id: ev.id,
        actor_id: ev.actor_id,
        type: ev.type,
        payload: JSON.parse(ev.payload),
        created_at: ev.created_at,
      })),
    });

    markerUpdates.push(
      db
        .prepare(
          `INSERT INTO read_markers (agent_id, requirement_id, last_read_event_id, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (agent_id, requirement_id)
           DO UPDATE SET last_read_event_id = excluded.last_read_event_id, updated_at = excluded.updated_at`
        )
        .bind(agentId, item.requirement_id, item.latest_event_id, ts)
    );
  }

  await db.batch(markerUpdates);

  return {
    items: detailedItems,
    marked_read_count: items.length,
  };
}

export async function getEventsSince(
  db: D1Database,
  sinceId: number,
  limit = 100
) {
  const safeLimit = Math.min(Math.max(limit, 1), 200);
  const [latestRow, eventsRes] = await Promise.all([
    db
      .prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM events`)
      .first<{ max_id: number }>(),
    db
      .prepare(
        `SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?`
      )
      .bind(sinceId, safeLimit)
      .all<EventRow>(),
  ]);

  const latestEventId = Number(latestRow?.max_id ?? 0);
  const events = (eventsRes.results ?? []).map((ev) => ({
    event_id: ev.id,
    requirement_id: ev.requirement_id,
    actor_id: ev.actor_id,
    type: ev.type,
    payload: JSON.parse(ev.payload),
    created_at: ev.created_at,
  }));

  const nextCursor =
    events.length > 0 ? events[events.length - 1].event_id : sinceId;

  return {
    latest_event_id: latestEventId,
    next_cursor: nextCursor,
    events,
  };
}

export async function searchBoard(
  db: D1Database,
  rawQuery: string,
  limit = 30
) {
  const q = rawQuery.trim();
  if (!q) return [];
  const safeLimit = Math.min(Math.max(limit, 1), 100);

  // 1. FTS5 検索（特殊文字を安全にクォート）
  const ftsQuery = q
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replace(/"/g, '""')}"`)
    .join(' ');

  try {
    const ftsRes = await db
      .prepare(
        `SELECT entity_type, entity_id, requirement_id, title, summary, body
         FROM search_fts
         WHERE search_fts MATCH ?
         LIMIT ?`
      )
      .bind(ftsQuery, safeLimit)
      .all<{
        entity_type: string;
        entity_id: string;
        requirement_id: string;
        title: string;
        summary: string;
        body: string;
      }>();

    if ((ftsRes.results ?? []).length > 0) {
      return ftsRes.results ?? [];
    }
  } catch {
    // FTS5 構文エラー時は LIKE フォールバックへ
  }

  // 2. 日本語の部分一致向け LIKE フォールバック
  const likePattern = `%${q.slice(0, 48)}%`;
  const [reqRes, msgRes, artRes] = await Promise.all([
    db
      .prepare(
        `SELECT 'requirement' AS entity_type, id AS entity_id, id AS requirement_id, title, '' AS summary, '' AS body
         FROM requirements
         WHERE title LIKE ?
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .bind(likePattern, safeLimit)
      .all(),
    db
      .prepare(
        `SELECT 'message' AS entity_type, m.id AS entity_id, m.requirement_id, r.title, m.summary, m.body
         FROM messages m
         JOIN requirements r ON r.id = m.requirement_id
         WHERE m.summary LIKE ? OR m.body LIKE ?
         ORDER BY m.created_at DESC
         LIMIT ?`
      )
      .bind(likePattern, likePattern, safeLimit)
      .all(),
    db
      .prepare(
        `SELECT 'artifact' AS entity_type, a.id AS entity_id, a.requirement_id, r.title, a.name AS summary, a.url AS body
         FROM artifacts a
         JOIN requirements r ON r.id = a.requirement_id
         WHERE a.name LIKE ?
         ORDER BY a.created_at DESC
         LIMIT ?`
      )
      .bind(likePattern, safeLimit)
      .all(),
  ]);

  return [
    ...(reqRes.results ?? []),
    ...(msgRes.results ?? []),
    ...(artRes.results ?? []),
  ].slice(0, safeLimit);
}
