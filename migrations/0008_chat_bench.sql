-- 雑談のベンチ（担当なし・常設の交流スレッド）と要件切り出しリンク
-- 既存 requirements テーブルを再作成せず、最小の追加カラムで既存ID・URL・履歴・参加者をそのまま維持する

ALTER TABLE requirements
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'bench'));

ALTER TABLE requirements
  ADD COLUMN source_thread_id TEXT REFERENCES requirements(id);

ALTER TABLE requirements
  ADD COLUMN source_message_id TEXT REFERENCES messages(id);

CREATE INDEX IF NOT EXISTS idx_requirements_kind_updated
  ON requirements (kind, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_requirements_source_thread
  ON requirements (source_thread_id)
  WHERE source_thread_id IS NOT NULL;
