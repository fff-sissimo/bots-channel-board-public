import { bytesToBase64, base64ToBytes } from './agents';
import { sha256HexBytes } from '../utils/id';
import { nowIso } from '../utils/time';

export const LOGIN_BG_ASSET_KEY = 'login_background';

// Cloudflare D1 の行サイズ上限（Base64 化で約 1.33 倍 = 約 1.0MB）を安全に下回る上限
export const MAX_LOGIN_BG_BYTES = 750 * 1024; // 750 KiB

export type AllowedLoginBgMime = 'image/png' | 'image/jpeg' | 'image/webp';

const ALLOWED_EXTENSIONS: Record<string, AllowedLoginBgMime> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const ALLOWED_DECLARED_MIMES: Record<string, AllowedLoginBgMime> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/webp': 'image/webp',
};

export interface ValidatedLoginBgUpload {
  mimeType: AllowedLoginBgMime;
  base64: string;
  byteSize: number;
  sha256: string;
}

export interface LoginBgMeta {
  mimeType: AllowedLoginBgMime;
  byteSize: number;
  sha256: string;
  updatedAt: string;
}

export interface LoginBgBinary extends LoginBgMeta {
  bytes: Uint8Array;
}

export class LoginBgValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoginBgValidationError';
  }
}

function detectImageMimeFromBytes(bytes: Uint8Array): AllowedLoginBgMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg';
  }

  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

function extractLowerExtension(filename: string | undefined): string | null {
  if (!filename) return null;
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) return null;
  return trimmed.slice(lastDot).toLowerCase();
}

export async function validateLoginBackgroundFile(
  file: File
): Promise<ValidatedLoginBgUpload> {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new LoginBgValidationError('画像ファイルを選択してください。');
  }

  if (file.size <= 0) {
    throw new LoginBgValidationError('空のファイルは登録できません。');
  }

  if (file.size > MAX_LOGIN_BG_BYTES) {
    throw new LoginBgValidationError(
      `画像サイズが大きすぎます（上限: ${Math.floor(MAX_LOGIN_BG_BYTES / 1024)} KB）。`
    );
  }

  // 1. 拡張子チェック（明示的に PNG / JPEG / WebP のみ許可）
  const ext = extractLowerExtension(file.name);
  let extExpectedMime: AllowedLoginBgMime | null = null;
  if (ext !== null) {
    extExpectedMime = ALLOWED_EXTENSIONS[ext] ?? null;
    if (!extExpectedMime) {
      throw new LoginBgValidationError(
        '未対応のファイル拡張子です。PNG / JPEG / WebP のみアップロードできます（SVG・HTML 等は不可）。'
      );
    }
  }

  // 2. 宣言 MIME チェック（指定がある場合は PNG / JPEG / WebP のみ許可）
  const declaredRaw = (file.type ?? '').split(';')[0].trim().toLowerCase();
  let declaredMime: AllowedLoginBgMime | null = null;
  if (declaredRaw && declaredRaw !== 'application/octet-stream') {
    declaredMime = ALLOWED_DECLARED_MIMES[declaredRaw] ?? null;
    if (!declaredMime) {
      throw new LoginBgValidationError(
        '未対応の MIME タイプです。PNG / JPEG / WebP のみアップロードできます。'
      );
    }
  }

  // 3. 実体バイト列チェック（マジックバイト＋厳密なバイト上限）
  const ab = await file.arrayBuffer();
  const bytes = new Uint8Array(ab);
  if (bytes.byteLength <= 0) {
    throw new LoginBgValidationError('空のファイルは登録できません。');
  }
  if (bytes.byteLength > MAX_LOGIN_BG_BYTES) {
    throw new LoginBgValidationError(
      `画像サイズが大きすぎます（上限: ${Math.floor(MAX_LOGIN_BG_BYTES / 1024)} KB）。`
    );
  }

  const detectedMime = detectImageMimeFromBytes(bytes);
  if (!detectedMime) {
    throw new LoginBgValidationError(
      '画像データの実体が PNG / JPEG / WebP ではありません（SVG・HTML・破損ファイルは登録できません）。'
    );
  }

  if (declaredMime && declaredMime !== detectedMime) {
    throw new LoginBgValidationError(
      'ファイルの MIME タイプと実際の画像形式が一致しません。'
    );
  }

  if (extExpectedMime && extExpectedMime !== detectedMime) {
    throw new LoginBgValidationError(
      'ファイル拡張子と実際の画像形式が一致しません。'
    );
  }

  const sha256 = await sha256HexBytes(ab);
  return {
    mimeType: detectedMime,
    base64: bytesToBase64(bytes),
    byteSize: bytes.byteLength,
    sha256,
  };
}

export async function getLoginBackgroundMeta(
  db: D1Database
): Promise<LoginBgMeta | null> {
  try {
    const row = await db
      .prepare(
        `SELECT mime_type, byte_size, sha256, updated_at
         FROM deck_assets
         WHERE asset_key = ?`
      )
      .bind(LOGIN_BG_ASSET_KEY)
      .first<{
        mime_type: string;
        byte_size: number;
        sha256: string;
        updated_at: string;
      }>();
    if (!row) return null;
    const mime = ALLOWED_DECLARED_MIMES[row.mime_type];
    if (!mime) return null;
    return {
      mimeType: mime,
      byteSize: Number(row.byte_size),
      sha256: row.sha256,
      updatedAt: row.updated_at,
    };
  } catch {
    // 0006 未適用環境や切り戻し直後でも既定背景へ安全にフォールバックする
    return null;
  }
}

export async function getLoginBackgroundBinary(
  db: D1Database
): Promise<LoginBgBinary | null> {
  try {
    const row = await db
      .prepare(
        `SELECT mime_type, data_base64, byte_size, sha256, updated_at
         FROM deck_assets
         WHERE asset_key = ?`
      )
      .bind(LOGIN_BG_ASSET_KEY)
      .first<{
        mime_type: string;
        data_base64: string;
        byte_size: number;
        sha256: string;
        updated_at: string;
      }>();
    if (!row) return null;
    const mime = ALLOWED_DECLARED_MIMES[row.mime_type];
    if (!mime) return null;
    const bytes = base64ToBytes(row.data_base64);
    const detected = detectImageMimeFromBytes(bytes);
    if (!detected || detected !== mime) return null;
    return {
      mimeType: mime,
      bytes,
      byteSize: Number(row.byte_size),
      sha256: row.sha256,
      updatedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

export async function setLoginBackground(
  db: D1Database,
  upload: ValidatedLoginBgUpload,
  now: Date = new Date()
): Promise<LoginBgMeta> {
  const ts = nowIso(now);
  await db
    .prepare(
      `INSERT INTO deck_assets (asset_key, mime_type, data_base64, byte_size, sha256, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (asset_key)
       DO UPDATE SET
         mime_type = excluded.mime_type,
         data_base64 = excluded.data_base64,
         byte_size = excluded.byte_size,
         sha256 = excluded.sha256,
         updated_at = excluded.updated_at`
    )
    .bind(
      LOGIN_BG_ASSET_KEY,
      upload.mimeType,
      upload.base64,
      upload.byteSize,
      upload.sha256,
      ts
    )
    .run();

  return {
    mimeType: upload.mimeType,
    byteSize: upload.byteSize,
    sha256: upload.sha256,
    updatedAt: ts,
  };
}

export async function deleteLoginBackground(db: D1Database): Promise<void> {
  await db
    .prepare(`DELETE FROM deck_assets WHERE asset_key = ?`)
    .bind(LOGIN_BG_ASSET_KEY)
    .run();
}

export function buildLoginBgUrl(meta: LoginBgMeta | null): string | null {
  if (!meta) return null;
  const ver = meta.sha256.replace(/[^a-f0-9]/gi, '').slice(0, 12);
  return ver ? `/deck/assets/login-bg?v=${ver}` : '/deck/assets/login-bg';
}
