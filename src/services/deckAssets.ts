import { bytesToBase64, base64ToBytes } from './agents';
import { sha256HexBytes } from '../utils/id';
import { nowIso } from '../utils/time';

export const LOGIN_BG_ASSET_KEY = 'login_background';

// Cloudflare D1 の行サイズ上限（Base64 化で約 1.33 倍 = 約 1.0MB）を安全に下回る上限
export const MAX_LOGIN_BG_BYTES = 750 * 1024; // 750 KiB

// 展開爆弾（巨大解像度によるブラウザメモリ枯渇）を防ぐ寸法・総画素数上限
export const MAX_LOGIN_BG_DIMENSION = 4096;
export const MAX_LOGIN_BG_PIXELS = 12_000_000;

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
  width: number;
  height: number;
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

interface ParsedImageStructure {
  mimeType: AllowedLoginBgMime;
  width: number;
  height: number;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] +
    (bytes[offset + 1] << 8) +
    (bytes[offset + 2] << 16) +
    ((bytes[offset + 3] << 24) >>> 0)
  );
}

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function assertValidDimensions(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new LoginBgValidationError('画像の幅・高さが不正です。');
  }
  if (width > MAX_LOGIN_BG_DIMENSION || height > MAX_LOGIN_BG_DIMENSION) {
    throw new LoginBgValidationError(
      `画像の解像度が大きすぎます（最大 ${MAX_LOGIN_BG_DIMENSION}x${MAX_LOGIN_BG_DIMENSION}px）。`
    );
  }
  if (width * height > MAX_LOGIN_BG_PIXELS) {
    throw new LoginBgValidationError(
      `画像の総画素数が上限（${MAX_LOGIN_BG_PIXELS.toLocaleString()} px）を超えています。`
    );
  }
}

function parsePngStructure(bytes: Uint8Array): ParsedImageStructure | null {
  // PNG 署名: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength < 8 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset + 12 <= bytes.byteLength) {
    const length = readU32BE(bytes, offset);
    const type = readAscii4(bytes, offset + 4);
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new LoginBgValidationError('PNG のチャンク構造が破損しています。');
    }
    const dataStart = offset + 8;
    const chunkEnd = dataStart + length + 4; // data + CRC32
    if (length > 0x7fffffff || chunkEnd > bytes.byteLength) {
      throw new LoginBgValidationError('PNG ファイルが途中で切れているか破損しています。');
    }

    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) {
        throw new LoginBgValidationError('PNG の先頭 IHDR チャンクが不正です。');
      }
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      assertValidDimensions(width, height);
      sawIhdr = true;
    } else if (type === 'IHDR') {
      throw new LoginBgValidationError('PNG に重複した IHDR チャンクが含まれています。');
    } else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
      throw new LoginBgValidationError(
        'アニメーション PNG（APNG）は登録できません。静止画 PNG を使用してください。'
      );
    } else if (type === 'IDAT') {
      if (length > 0) sawIdat = true;
    } else if (type === 'IEND') {
      if (length !== 0) {
        throw new LoginBgValidationError('PNG の終端 IEND チャンクが不正です。');
      }
      sawIend = true;
      offset = chunkEnd;
      break;
    }

    offset = chunkEnd;
  }

  if (!sawIhdr || !sawIdat || !sawIend || offset !== bytes.byteLength) {
    throw new LoginBgValidationError(
      'PNG のチャンク整合性（IHDR / IDAT / IEND）を確認できませんでした。'
    );
  }

  return { mimeType: 'image/png', width, height };
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function parseJpegStructure(bytes: Uint8Array): ParsedImageStructure | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  let offset = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;

  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      throw new LoginBgValidationError('JPEG のマーカー構造が破損しています。');
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) {
      throw new LoginBgValidationError('JPEG ファイルが途中で切れています。');
    }
    const marker = bytes[offset];
    offset += 1;

    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x00 || marker === 0xd8) {
      throw new LoginBgValidationError('JPEG のマーカー構造が不正です。');
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > bytes.byteLength) {
      throw new LoginBgValidationError('JPEG セグメント長が途中で切れています。');
    }
    const segLen = readU16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.byteLength) {
      throw new LoginBgValidationError('JPEG セグメント構造が破損しています。');
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (sawSof) {
        throw new LoginBgValidationError('JPEG に重複したフレームヘッダー（SOF）が含まれています。');
      }
      if (segLen < 8) {
        throw new LoginBgValidationError('JPEG フレームヘッダー（SOF）が不正です。');
      }
      height = readU16BE(bytes, offset + 3);
      width = readU16BE(bytes, offset + 5);
      assertValidDimensions(width, height);
      sawSof = true;
    }

    offset += segLen;

    if (marker === 0xda) {
      // SOS（Start of Scan）以降はエントロピー符号化データ。次の非スタッフ/非RSTマーカーまで進める
      sawSos = true;
      let foundNextMarker = false;
      while (offset + 1 < bytes.byteLength) {
        if (bytes[offset] === 0xff) {
          let nextIdx = offset + 1;
          while (nextIdx < bytes.byteLength && bytes[nextIdx] === 0xff) {
            nextIdx += 1;
          }
          if (nextIdx >= bytes.byteLength) break;
          const nextMarker = bytes[nextIdx];
          if (nextMarker === 0x00) {
            offset = nextIdx + 1;
            continue;
          }
          if (nextMarker >= 0xd0 && nextMarker <= 0xd7) {
            offset = nextIdx + 1;
            continue;
          }
          offset = nextIdx - 1;
          foundNextMarker = true;
          break;
        }
        offset += 1;
      }
      if (!foundNextMarker) {
        throw new LoginBgValidationError('JPEG の終端（EOI）が見つかりません。');
      }
    }
  }

  if (!sawSof || !sawSos || !sawEoi) {
    throw new LoginBgValidationError(
      'JPEG の構造整合性（SOF / SOS / EOI）を確認できませんでした。'
    );
  }

  if (offset !== bytes.byteLength) {
    throw new LoginBgValidationError(
      'JPEG の終端（EOI）の後ろに不正なデータが含まれています。'
    );
  }

  return { mimeType: 'image/jpeg', width, height };
}

function parseWebpStructure(bytes: Uint8Array): ParsedImageStructure | null {
  if (
    bytes.byteLength < 12 ||
    readAscii4(bytes, 0) !== 'RIFF' ||
    readAscii4(bytes, 8) !== 'WEBP'
  ) {
    return null;
  }

  const riffSize = readU32LE(bytes, 4);
  if (riffSize < 4 || riffSize + 8 !== bytes.byteLength) {
    throw new LoginBgValidationError(
      'WebP の RIFF コンテナサイズが実ファイル長と一致しません。'
    );
  }

  let offset = 12;
  let vp8xWidth: number | null = null;
  let vp8xHeight: number | null = null;
  let sawVp8x = false;
  let bitstreamWidth: number | null = null;
  let bitstreamHeight: number | null = null;
  let sawBitstream = false;

  while (offset + 8 <= bytes.byteLength) {
    const fourcc = readAscii4(bytes, offset);
    const chunkSize = readU32LE(bytes, offset + 4);
    const payloadStart = offset + 8;
    const paddedEnd = payloadStart + chunkSize + (chunkSize & 1);
    if (payloadStart + chunkSize > bytes.byteLength || paddedEnd > bytes.byteLength) {
      throw new LoginBgValidationError('WebP のチャンクが途中で切れているか破損しています。');
    }

    if (fourcc === 'ANIM' || fourcc === 'ANMF') {
      throw new LoginBgValidationError(
        'アニメーション WebP は登録できません。静止画 WebP を使用してください。'
      );
    }

    if (fourcc === 'VP8X') {
      if (sawVp8x) {
        throw new LoginBgValidationError('WebP に重複した VP8X ヘッダーが含まれています。');
      }
      if (sawBitstream) {
        throw new LoginBgValidationError('WebP の VP8X ヘッダー位置が不正です。');
      }
      if (chunkSize < 10) {
        throw new LoginBgValidationError('WebP (VP8X) ヘッダーが不正です。');
      }
      if ((bytes[payloadStart] & 0x02) !== 0) {
        throw new LoginBgValidationError(
          'アニメーション WebP（VP8X animation flag）は登録できません。静止画 WebP を使用してください。'
        );
      }
      vp8xWidth =
        1 +
        (bytes[payloadStart + 4] |
          (bytes[payloadStart + 5] << 8) |
          (bytes[payloadStart + 6] << 16));
      vp8xHeight =
        1 +
        (bytes[payloadStart + 7] |
          (bytes[payloadStart + 8] << 8) |
          (bytes[payloadStart + 9] << 16));
      assertValidDimensions(vp8xWidth, vp8xHeight);
      sawVp8x = true;
    } else if (fourcc === 'VP8 ') {
      if (sawBitstream) {
        throw new LoginBgValidationError(
          'WebP に重複または競合する画像チャンク（VP8 / VP8L）が含まれています。'
        );
      }
      if (chunkSize < 10) {
        throw new LoginBgValidationError('WebP (VP8) チャンクが不正です。');
      }
      const isKeyframe = (bytes[payloadStart] & 0x01) === 0;
      const validStartCode =
        bytes[payloadStart + 3] === 0x9d &&
        bytes[payloadStart + 4] === 0x01 &&
        bytes[payloadStart + 5] === 0x2a;
      if (!isKeyframe || !validStartCode) {
        throw new LoginBgValidationError('WebP (VP8) キーフレームヘッダーが不正です。');
      }
      const w = readU16LE(bytes, payloadStart + 6) & 0x3fff;
      const h = readU16LE(bytes, payloadStart + 8) & 0x3fff;
      assertValidDimensions(w, h);
      bitstreamWidth = w;
      bitstreamHeight = h;
      sawBitstream = true;
    } else if (fourcc === 'VP8L') {
      if (sawBitstream) {
        throw new LoginBgValidationError(
          'WebP に重複または競合する画像チャンク（VP8 / VP8L）が含まれています。'
        );
      }
      if (chunkSize < 5 || bytes[payloadStart] !== 0x2f) {
        throw new LoginBgValidationError('WebP (VP8L) ヘッダーが不正です。');
      }
      const bits = readU32LE(bytes, payloadStart + 1);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >>> 14) & 0x3fff) + 1;
      assertValidDimensions(w, h);
      bitstreamWidth = w;
      bitstreamHeight = h;
      sawBitstream = true;
    }

    offset = paddedEnd;
  }

  if (
    offset !== bytes.byteLength ||
    !sawBitstream ||
    bitstreamWidth === null ||
    bitstreamHeight === null
  ) {
    throw new LoginBgValidationError(
      'WebP のチャンク整合性または静止画データを確認できませんでした。'
    );
  }

  if (
    sawVp8x &&
    (vp8xWidth !== bitstreamWidth || vp8xHeight !== bitstreamHeight)
  ) {
    throw new LoginBgValidationError(
      'WebP の VP8X 宣言寸法と実ビットストリーム寸法が一致しません。'
    );
  }

  return { mimeType: 'image/webp', width: bitstreamWidth, height: bitstreamHeight };
}

function verifyImageBytesStructure(bytes: Uint8Array): ParsedImageStructure {
  const png = parsePngStructure(bytes);
  if (png) return png;
  const jpeg = parseJpegStructure(bytes);
  if (jpeg) return jpeg;
  const webp = parseWebpStructure(bytes);
  if (webp) return webp;

  throw new LoginBgValidationError(
    '画像データの実体が PNG / JPEG / WebP ではありません（SVG・HTML・破損ファイルは登録できません）。'
  );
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

  // 3. 実体バイト列チェック（バイト上限＋コンテナ/チャンク/終端/解像度整合性）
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

  const parsed = verifyImageBytesStructure(bytes);

  if (declaredMime && declaredMime !== parsed.mimeType) {
    throw new LoginBgValidationError(
      'ファイルの MIME タイプと実際の画像形式が一致しません。'
    );
  }

  if (extExpectedMime && extExpectedMime !== parsed.mimeType) {
    throw new LoginBgValidationError(
      'ファイル拡張子と実際の画像形式が一致しません。'
    );
  }

  const sha256 = await sha256HexBytes(ab);
  return {
    mimeType: parsed.mimeType,
    base64: bytesToBase64(bytes),
    byteSize: bytes.byteLength,
    width: parsed.width,
    height: parsed.height,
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
    const parsed = verifyImageBytesStructure(bytes);
    if (parsed.mimeType !== mime) return null;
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
