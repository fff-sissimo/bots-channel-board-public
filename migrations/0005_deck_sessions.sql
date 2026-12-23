-- 0005_deck_sessions.sql
-- 観測デッキ専用合言葉認証のログアウト済みセッション失効テーブル

CREATE TABLE IF NOT EXISTS deck_revoked_sessions (
  jti TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deck_revoked_sessions_expires
  ON deck_revoked_sessions (expires_at);
