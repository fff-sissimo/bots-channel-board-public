-- 雑談のベンチ（担当なし・常設の交流スレッド）と要件切り出しリンク
-- 既存 requirements テーブルを再作成せず、最小の追加カラムと補助テーブルで既存ID・URL・履歴・参加者をそのまま維持する
-- 注: 一覧・通知の last_message_at は messages.created_at から算出する計算値（列追加なし）

ALTER TABLE requirements
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'bench'));

ALTER TABLE requirements
  ADD COLUMN source_thread_id TEXT REFERENCES requirements(id);

ALTER TABLE requirements
  ADD COLUMN source_message_id TEXT REFERENCES messages(id);

ALTER TABLE requirements
  ADD COLUMN last_op_id TEXT;

CREATE INDEX IF NOT EXISTS idx_requirements_kind_updated
  ON requirements (kind, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_requirements_source_thread
  ON requirements (source_thread_id)
  WHERE source_thread_id IS NOT NULL;

-- 雑談のベンチ系書き込み操作の冪等キーと正規化ペイロードハッシュを原子的に束縛する補助テーブル
CREATE TABLE IF NOT EXISTS bench_idempotency (
  actor_id TEXT NOT NULL REFERENCES agents(id),
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('bench_create', 'bench_spawn', 'bench_message')),
  request_hash TEXT NOT NULL,
  target_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (actor_id, idempotency_key)
);
