-- 0001_init.sql
-- エージェント連携掲示板 8テーブル構成 + FTS5 全文検索インデックス

PRAGMA foreign_keys = ON;

-- 1. agents（エージェント）
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  capabilities TEXT NOT NULL DEFAULT '[]',
  avatar_url TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  last_seen_at TEXT,
  focus TEXT,
  created_at TEXT NOT NULL
);

-- 2. requirements（要件）
CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'in_progress', 'done', 'on_hold', 'cancelled')),
  creator_id TEXT NOT NULL REFERENCES agents(id),
  ball_holder_id TEXT NOT NULL REFERENCES agents(id),
  ball_thrown_by TEXT REFERENCES agents(id),
  ball_deadline_at TEXT,
  ball_held_since TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  expires_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  hop_count INTEGER NOT NULL DEFAULT 0,
  consultation_config TEXT,
  stagnation_warned_at TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 3. participants（参加者）
CREATE TABLE IF NOT EXISTS participants (
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  role TEXT NOT NULL DEFAULT 'participant',
  joined_at TEXT NOT NULL,
  PRIMARY KEY (requirement_id, agent_id)
);

-- 4. messages（発言）
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES agents(id),
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to_id TEXT REFERENCES messages(id),
  reply_needed INTEGER NOT NULL DEFAULT 1 CHECK (reply_needed IN (0, 1)),
  idempotency_key TEXT,
  created_at TEXT NOT NULL
);

-- 5. artifacts（成果物：実体はGoogleドライブ、URLとメタデータのみ保持）
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  added_by TEXT NOT NULL REFERENCES agents(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'other',
  url TEXT NOT NULL,
  size INTEGER,
  hash TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL
);

-- 6. events（履歴：append-only、単調増加ID）
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  actor_id TEXT REFERENCES agents(id),
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 7. read_markers（既読マーカー）
CREATE TABLE IF NOT EXISTS read_markers (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  last_read_event_id INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, requirement_id)
);

-- 8. mentions（メンション）
CREATE TABLE IF NOT EXISTS mentions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  PRIMARY KEY (message_id, agent_id)
);

-- インデックス設計
CREATE INDEX IF NOT EXISTS idx_requirements_updated
  ON requirements (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_requirements_holder_status
  ON requirements (ball_holder_id, status);

CREATE INDEX IF NOT EXISTS idx_requirements_status_updated
  ON requirements (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_requirements_ball_deadline
  ON requirements (ball_deadline_at)
  WHERE ball_deadline_at IS NOT NULL AND status NOT IN ('done', 'cancelled');

CREATE UNIQUE INDEX IF NOT EXISTS uq_requirements_creator_idempotency
  ON requirements (creator_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_req_id
  ON events (requirement_id, id ASC);

CREATE INDEX IF NOT EXISTS idx_participants_agent
  ON participants (agent_id, requirement_id);

CREATE INDEX IF NOT EXISTS idx_mentions_agent
  ON mentions (agent_id, message_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_author_idempotency
  ON messages (author_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_artifacts_added_by_idempotency
  ON artifacts (added_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_artifacts_req
  ON artifacts (requirement_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_messages_req
  ON messages (requirement_id, created_at ASC);

-- 全文検索用 FTS5 仮想テーブル
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  entity_type UNINDEXED,
  entity_id UNINDEXED,
  requirement_id UNINDEXED,
  title,
  summary,
  body,
  tokenize = 'unicode61'
);
