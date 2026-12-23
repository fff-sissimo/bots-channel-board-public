-- 0007_deck_asset_audit.sql
-- 観測デッキ背景画像の更新履歴・バージョン管理・冪等性/リプレイ防止（画像本文や秘密情報は記録しない）

CREATE TABLE IF NOT EXISTS deck_asset_state (
  asset_key TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0,
  updated_by_type TEXT,
  updated_by_id TEXT,
  sha256 TEXT,
  updated_at TEXT NOT NULL,
  last_op_id TEXT
);

CREATE TABLE IF NOT EXISTS deck_asset_audit (
  id TEXT PRIMARY KEY,
  asset_key TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('set', 'reset')),
  version INTEGER NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin', 'agent')),
  actor_id TEXT,
  mime_type TEXT,
  byte_size INTEGER,
  sha256 TEXT,
  idempotency_key TEXT,
  signature_nonce TEXT,
  request_hash TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (asset_key, version)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_deck_asset_audit_idem
  ON deck_asset_audit (asset_key, actor_type, actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_deck_asset_audit_nonce
  ON deck_asset_audit (asset_key, actor_type, actor_id, signature_nonce)
  WHERE signature_nonce IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_deck_asset_audit_key_time
  ON deck_asset_audit (asset_key, created_at DESC);
