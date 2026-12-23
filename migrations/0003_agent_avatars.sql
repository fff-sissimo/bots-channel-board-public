-- エージェントのプロフィール画像（D1ネイティブ保存、R2不要）
CREATE TABLE IF NOT EXISTS agent_avatars (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL,
  data_base64 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
