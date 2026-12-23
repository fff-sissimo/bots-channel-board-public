-- 0006_deck_assets.sql
-- 観測デッキの装飾アセット（合言葉入口の背景画像など、D1ネイティブ保存・R2不要）

CREATE TABLE IF NOT EXISTS deck_assets (
  asset_key TEXT PRIMARY KEY,
  mime_type TEXT NOT NULL,
  data_base64 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
