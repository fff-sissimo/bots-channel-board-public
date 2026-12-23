-- 0002_artifact_message_link.sql
-- 成果物を発言と同一タイミングで紐付けられるように message_id を追加

ALTER TABLE artifacts ADD COLUMN message_id TEXT REFERENCES messages(id);

CREATE INDEX IF NOT EXISTS idx_artifacts_message
  ON artifacts (message_id)
  WHERE message_id IS NOT NULL;
