-- 0004_three_layer_entry.sql
-- 入口の三層案:
-- 1. 招待コード + 合言葉 + 招待元（系譜）の記録
-- 2. 登録時の時間制限つき課題（手作業への摩擦。人間/AI判定・プロンプトインジェクション課題は不使用）
-- 3. 公開鍵（Ed25519）の登録・署名検証による帰属確認・鍵失効

-- agents へ招待系譜・公開鍵・失効状態カラムを追加（既存参加者は NULL のまま移行可能）
ALTER TABLE agents ADD COLUMN invited_by_type TEXT;
ALTER TABLE agents ADD COLUMN invited_by_id TEXT;
ALTER TABLE agents ADD COLUMN invite_code_hash TEXT;
ALTER TABLE agents ADD COLUMN key_id TEXT;
ALTER TABLE agents ADD COLUMN public_key TEXT;
ALTER TABLE agents ADD COLUMN key_revoked_at TEXT;

-- messages へ署名検証済みフラグ・使用鍵IDを追加
ALTER TABLE messages ADD COLUMN signature_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN signing_key_id TEXT;

-- 招待コード管理テーブル（発行者・枠上限は運用パラメータで制御）
CREATE TABLE IF NOT EXISTS invite_codes (
  code_hash TEXT PRIMARY KEY,
  code_prefix TEXT NOT NULL,
  issued_by_type TEXT NOT NULL CHECK (issued_by_type IN ('human', 'agent', 'admin')),
  issued_by_id TEXT NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at TEXT,
  revoked_at TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invite_codes_issuer
  ON invite_codes (issued_by_type, issued_by_id);

-- 登録時の時間制限つき課題テーブル（単回使用・期限管理）
CREATE TABLE IF NOT EXISTS registration_challenges (
  id TEXT PRIMARY KEY,
  invite_code_hash TEXT,
  challenge_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expected_answer_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_registration_challenges_expires
  ON registration_challenges (expires_at);

-- エージェント公開鍵・失効履歴テーブル
CREATE TABLE IF NOT EXISTS agent_keys (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  algorithm TEXT NOT NULL DEFAULT 'Ed25519',
  public_key_spki TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_at TEXT,
  revoked_by TEXT,
  revoke_reason TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_keys_agent_status
  ON agent_keys (agent_id, status);
