import { bytesToBase64, base64ToBytes } from './agents';
import { sha256Hex, sha256HexBytes } from '../utils/id';
import { nowIso } from '../utils/time';

export const LOGIN_BG_ASSET_KEY = 'login_background';

// Cloudflare D1 の行サイズ上限（Base64 化で約 1.33 倍 = 約 1.0MB）を安全に下回る上限
export const MAX_LOGIN_BG_BYTES = 750 * 1024; // 750 KiB
export const MAX_LOGIN_BG_BASE64_CHARS = Math.ceil(MAX_LOGIN_BG_BYTES / 3) * 4; // 1,024,000 chars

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

export type LoginBgActorType = 'admin' | 'agent';

export interface LoginBgMeta {
  mimeType: AllowedLoginBgMime;
  byteSize: number;
  sha256: string;
  updatedAt: string;
  updatedByType?: LoginBgActorType | null;
  updatedById?: string | null;
}

export interface LoginBgState {
  configured: boolean;
  version: number;
  mimeType: AllowedLoginBgMime | null;
  byteSize: number | null;
  sha256: string | null;
  updatedAt: string | null;
  updatedByType: LoginBgActorType | null;
  updatedById: string | null;
  assetUrl: string | null;
}

export interface LoginBgMutationResult {
  state: LoginBgState;
  idempotentReplay: boolean;
  appliedVersion: number;
  appliedAction: 'set' | 'reset';
  appliedSha256: string | null;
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

export class LoginBgConflictError extends Error {
  readonly currentVersion: number;
  readonly expectedVersion?: number;
  constructor(currentVersion: number, expectedVersion?: number) {
    super(
      expectedVersion !== undefined
        ? `背景画像のバージョンが衝突しました（指定: ${expectedVersion}, 最新: ${currentVersion}）。`
        : `他の更新と競合しました（最新バージョン: ${currentVersion}）。`
    );
    this.name = 'LoginBgConflictError';
    this.currentVersion = currentVersion;
    this.expectedVersion = expectedVersion;
  }
}

export class LoginBgReplayError extends Error {
  constructor() {
    super('使用済みの署名ナンス（X-Signature-Nonce）による再送は拒否されました。');
    this.name = 'LoginBgReplayError';
  }
}

export class LoginBgIdempotencyConflictError extends Error {
  constructor() {
    super('同じ Idempotency-Key が異なる操作または異なる内容（バージョン・画像）で既に使用されています。');
    this.name = 'LoginBgIdempotencyConflictError';
  }
}

export class LoginBgStateDriftError extends Error {
  constructor() {
    super(
      '背景画像本体（deck_assets）とバージョン管理状態（deck_asset_state）が不一致のため更新を拒否しました（旧 Worker へのロールバック等で直接変更された可能性があります）。'
    );
    this.name = 'LoginBgStateDriftError';
  }
}

export function isMissingAuditSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table:\s*(?:main\.)?(?:deck_asset_state|deck_asset_audit)\b/i.test(msg);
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

export function decodeStrictBase64(
  raw: string,
  maxBytes: number = MAX_LOGIN_BG_BYTES
): Uint8Array {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new LoginBgValidationError('image_base64 は空にできません。');
  }
  const maxEncodedLen = Math.ceil(maxBytes / 3) * 4;
  if (raw.length > maxEncodedLen) {
    throw new LoginBgValidationError(
      `画像サイズが大きすぎます（上限: ${Math.floor(maxBytes / 1024)} KB）。`
    );
  }
  if (raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw new LoginBgValidationError(
      'image_base64 が不正な Base64 形式です（data: 接頭辞・空白・改行を含まない標準 Base64 を指定してください）。'
    );
  }

  let bin: string;
  try {
    bin = atob(raw);
  } catch {
    throw new LoginBgValidationError('image_base64 の Base64 デコードに失敗しました。');
  }
  if (bin.length <= 0 || bin.length > maxBytes) {
    throw new LoginBgValidationError(
      `画像サイズが大きすぎます（上限: ${Math.floor(maxBytes / 1024)} KB）。`
    );
  }

  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  // 正規 Base64（余剰パディングビットが 0）であることを再エンコード一致で保証
  if (bytesToBase64(bytes) !== raw) {
    throw new LoginBgValidationError('image_base64 のパディングビットが不正です。');
  }
  return bytes;
}

export async function validateLoginBackgroundBytes(
  bytes: Uint8Array,
  options: {
    declaredMime?: string | null;
    filename?: string;
    requireDeclaredMime?: boolean;
  } = {}
): Promise<ValidatedLoginBgUpload> {
  if (bytes.byteLength <= 0) {
    throw new LoginBgValidationError('空のファイルは登録できません。');
  }
  if (bytes.byteLength > MAX_LOGIN_BG_BYTES) {
    throw new LoginBgValidationError(
      `画像サイズが大きすぎます（上限: ${Math.floor(MAX_LOGIN_BG_BYTES / 1024)} KB）。`
    );
  }

  // 1. 拡張子チェック（指定がある場合、明示的に PNG / JPEG / WebP のみ許可）
  const ext = extractLowerExtension(options.filename);
  let extExpectedMime: AllowedLoginBgMime | null = null;
  if (ext !== null) {
    extExpectedMime = ALLOWED_EXTENSIONS[ext] ?? null;
    if (!extExpectedMime) {
      throw new LoginBgValidationError(
        '未対応のファイル拡張子です。PNG / JPEG / WebP のみアップロードできます（SVG・HTML 等は不可）。'
      );
    }
  }

  // 2. 宣言 MIME チェック
  const declaredRaw = (options.declaredMime ?? '').split(';')[0].trim().toLowerCase();
  let declaredMime: AllowedLoginBgMime | null = null;
  if (declaredRaw && declaredRaw !== 'application/octet-stream') {
    declaredMime = ALLOWED_DECLARED_MIMES[declaredRaw] ?? null;
    if (!declaredMime) {
      throw new LoginBgValidationError(
        '未対応の MIME タイプです。PNG / JPEG / WebP のみアップロードできます。'
      );
    }
  } else if (options.requireDeclaredMime) {
    throw new LoginBgValidationError(
      'mime_type は image/png / image/jpeg / image/webp のいずれかを明示指定してください。'
    );
  }

  // 3. 実体バイト列チェック（静止画 PNG / JPEG / WebP 構造・解像度・終端整合性）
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

  const sha256 = await sha256HexBytes(bytes);
  return {
    mimeType: parsed.mimeType,
    base64: bytesToBase64(bytes),
    byteSize: bytes.byteLength,
    width: parsed.width,
    height: parsed.height,
    sha256,
  };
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
  const ab = await file.arrayBuffer();
  return validateLoginBackgroundBytes(new Uint8Array(ab), {
    declaredMime: file.type,
    filename: file.name,
  });
}

export async function validateLoginBackgroundBase64(input: {
  imageBase64: string;
  mimeType: string;
  filename?: string;
}): Promise<ValidatedLoginBgUpload> {
  const bytes = decodeStrictBase64(input.imageBase64, MAX_LOGIN_BG_BYTES);
  return validateLoginBackgroundBytes(bytes, {
    declaredMime: input.mimeType,
    filename: input.filename,
    requireDeclaredMime: true,
  });
}

interface DeckAssetSnapshotRow {
  state_version: number | null;
  state_updated_by_type: string | null;
  state_updated_by_id: string | null;
  state_sha256: string | null;
  state_updated_at: string | null;
  asset_mime_type: string | null;
  asset_byte_size: number | null;
  asset_sha256: string | null;
  asset_updated_at: string | null;
}

interface DeckAssetAuditRow {
  id: string;
  action: 'set' | 'reset';
  version: number;
  sha256: string | null;
  request_hash: string | null;
}

function parseActorType(raw: string | null | undefined): LoginBgActorType | null {
  return raw === 'admin' || raw === 'agent' ? raw : null;
}

async function readSnapshotRow(db: D1Database): Promise<DeckAssetSnapshotRow | null> {
  return db
    .prepare(
      `WITH k(asset_key) AS (VALUES (?))
       SELECT
         s.version AS state_version,
         s.updated_by_type AS state_updated_by_type,
         s.updated_by_id AS state_updated_by_id,
         s.sha256 AS state_sha256,
         s.updated_at AS state_updated_at,
         a.mime_type AS asset_mime_type,
         a.byte_size AS asset_byte_size,
         a.sha256 AS asset_sha256,
         a.updated_at AS asset_updated_at
       FROM k
       LEFT JOIN deck_asset_state s ON s.asset_key = k.asset_key
       LEFT JOIN deck_assets a ON a.asset_key = k.asset_key`
    )
    .bind(LOGIN_BG_ASSET_KEY)
    .first<DeckAssetSnapshotRow>();
}

function isSnapshotDrifted(snap: DeckAssetSnapshotRow): boolean {
  if (snap.state_version === null || snap.state_version === undefined) {
    return false;
  }
  return (snap.state_sha256 ?? null) !== (snap.asset_sha256 ?? null);
}

async function ensureStateSnapshot(
  db: D1Database,
  now: Date
): Promise<DeckAssetSnapshotRow> {
  const existing = await readSnapshotRow(db);
  if (existing && existing.state_version !== null && existing.state_version !== undefined) {
    return existing;
  }

  // 初回のみ deck_assets の有無に応じた初期バージョンを INSERT OR IGNORE で作成する
  const ts = nowIso(now);
  await db
    .prepare(
      `INSERT OR IGNORE INTO deck_asset_state
         (asset_key, version, updated_by_type, updated_by_id, sha256, updated_at, last_op_id)
       SELECT
         ?,
         CASE WHEN a.asset_key IS NOT NULL THEN 1 ELSE 0 END,
         CASE WHEN a.asset_key IS NOT NULL THEN 'admin' ELSE NULL END,
         CASE WHEN a.asset_key IS NOT NULL THEN 'admin' ELSE NULL END,
         a.sha256,
         COALESCE(a.updated_at, ?),
         NULL
       FROM (SELECT 1) AS _one
       LEFT JOIN deck_assets a ON a.asset_key = ?`
    )
    .bind(LOGIN_BG_ASSET_KEY, ts, LOGIN_BG_ASSET_KEY)
    .run();

  const created = await readSnapshotRow(db);
  if (!created || created.state_version === null || created.state_version === undefined) {
    throw new Error('Failed to initialize deck_asset_state');
  }
  return created;
}

export async function getLoginBackgroundMeta(
  db: D1Database
): Promise<LoginBgMeta | null> {
  try {
    const snap = await readSnapshotRow(db);
    if (!snap || !snap.asset_mime_type || !snap.asset_sha256 || !snap.asset_updated_at) {
      return null;
    }
    const mime = ALLOWED_DECLARED_MIMES[snap.asset_mime_type];
    if (!mime) return null;
    return {
      mimeType: mime,
      byteSize: Number(snap.asset_byte_size ?? 0),
      sha256: snap.asset_sha256,
      updatedAt: snap.asset_updated_at,
      updatedByType: parseActorType(snap.state_updated_by_type),
      updatedById: snap.state_updated_by_id ?? null,
    };
  } catch (err) {
    if (isMissingAuditSchemaError(err)) {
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
        return null;
      }
    }
    // 0006 未適用環境でも既定背景へ安全にフォールバックする
    return null;
  }
}

export async function getLoginBackgroundState(
  db: D1Database
): Promise<LoginBgState> {
  try {
    const snap = await readSnapshotRow(db);
    if (snap && snap.asset_mime_type && snap.asset_sha256 && snap.asset_updated_at) {
      const mime = ALLOWED_DECLARED_MIMES[snap.asset_mime_type];
      if (mime) {
        const meta: LoginBgMeta = {
          mimeType: mime,
          byteSize: Number(snap.asset_byte_size ?? 0),
          sha256: snap.asset_sha256,
          updatedAt: snap.asset_updated_at,
          updatedByType: parseActorType(snap.state_updated_by_type) ?? 'admin',
          updatedById: snap.state_updated_by_id ?? 'admin',
        };
        return {
          configured: true,
          version: snap.state_version !== null ? Number(snap.state_version) : 1,
          mimeType: meta.mimeType,
          byteSize: meta.byteSize,
          sha256: meta.sha256,
          updatedAt: meta.updatedAt,
          updatedByType: meta.updatedByType ?? 'admin',
          updatedById: meta.updatedById ?? 'admin',
          assetUrl: buildLoginBgUrl(meta),
        };
      }
    }
    const ver = snap && snap.state_version !== null ? Number(snap.state_version) : 0;
    return {
      configured: false,
      version: ver,
      mimeType: null,
      byteSize: null,
      sha256: null,
      updatedAt: snap && ver > 0 ? snap.state_updated_at : null,
      updatedByType: parseActorType(snap?.state_updated_by_type),
      updatedById: snap?.state_updated_by_id ?? null,
      assetUrl: null,
    };
  } catch (err) {
    if (!isMissingAuditSchemaError(err)) {
      throw err;
    }
    const meta = await getLoginBackgroundMeta(db);
    if (meta) {
      return {
        configured: true,
        version: 1,
        mimeType: meta.mimeType,
        byteSize: meta.byteSize,
        sha256: meta.sha256,
        updatedAt: meta.updatedAt,
        updatedByType: 'admin',
        updatedById: 'admin',
        assetUrl: buildLoginBgUrl(meta),
      };
    }
    return {
      configured: false,
      version: 0,
      mimeType: null,
      byteSize: null,
      sha256: null,
      updatedAt: null,
      updatedByType: null,
      updatedById: null,
      assetUrl: null,
    };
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

async function findIdempotentAudit(
  db: D1Database,
  actorType: LoginBgActorType,
  actorId: string,
  idempotencyKey: string
): Promise<DeckAssetAuditRow | null> {
  return db
    .prepare(
      `SELECT id, action, version, sha256, request_hash
       FROM deck_asset_audit
       WHERE asset_key = ? AND actor_type = ? AND actor_id = ? AND idempotency_key = ?`
    )
    .bind(LOGIN_BG_ASSET_KEY, actorType, actorId, idempotencyKey)
    .first<DeckAssetAuditRow>();
}

async function findReplayNonceAudit(
  db: D1Database,
  actorType: LoginBgActorType,
  actorId: string,
  signatureNonce: string
): Promise<{ id: string } | null> {
  return db
    .prepare(
      `SELECT id
       FROM deck_asset_audit
       WHERE asset_key = ? AND actor_type = ? AND actor_id = ? AND signature_nonce = ?`
    )
    .bind(LOGIN_BG_ASSET_KEY, actorType, actorId, signatureNonce)
    .first<{ id: string }>();
}

async function computeRequestHash(params: {
  action: 'set' | 'reset';
  expectedVersion: number | null;
  mimeType: AllowedLoginBgMime | null;
  sha256: string | null;
}): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      action: params.action,
      expected_version: params.expectedVersion,
      mime_type: params.mimeType,
      sha256: params.sha256,
    })
  );
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /UNIQUE constraint failed/i.test(msg);
}

async function resolveIdempotentReplay(
  db: D1Database,
  prior: DeckAssetAuditRow,
  requestHash: string
): Promise<LoginBgMutationResult> {
  if (!prior.request_hash || prior.request_hash !== requestHash) {
    throw new LoginBgIdempotencyConflictError();
  }
  const current = await getLoginBackgroundState(db);
  return {
    state: current,
    idempotentReplay: true,
    appliedVersion: Number(prior.version),
    appliedAction: prior.action,
    appliedSha256: prior.sha256,
  };
}

export async function setLoginBackgroundWithAudit(
  db: D1Database,
  upload: ValidatedLoginBgUpload,
  opts: {
    actorType: LoginBgActorType;
    actorId: string;
    expectedVersion?: number;
    idempotencyKey?: string | null;
    signatureNonce?: string | null;
    now?: Date;
  }
): Promise<LoginBgMutationResult> {
  const now = opts.now ?? new Date();
  const ts = nowIso(now);
  const idem = opts.idempotencyKey?.trim() || null;
  const nonce = opts.signatureNonce?.trim() || null;
  const requestHash = await computeRequestHash({
    action: 'set',
    expectedVersion: opts.expectedVersion ?? null,
    mimeType: upload.mimeType,
    sha256: upload.sha256,
  });

  // 1. 冪等キー再送チェック（同一ペイロードなら巻き戻さず現在状態を返し、異なれば 409）
  if (idem) {
    const prior = await findIdempotentAudit(db, opts.actorType, opts.actorId, idem);
    if (prior) {
      return resolveIdempotentReplay(db, prior, requestHash);
    }
  }

  // 2. 署名ナンス再送チェック（同一ナンスの別リクエスト再送を拒否）
  if (nonce) {
    const seenNonce = await findReplayNonceAudit(db, opts.actorType, opts.actorId, nonce);
    if (seenNonce) {
      throw new LoginBgReplayError();
    }
  }

  // 3. 現在状態と実画像の整合確認・楽観的バージョン検証
  const snap = await ensureStateSnapshot(db, now);
  if (isSnapshotDrifted(snap)) {
    throw new LoginBgStateDriftError();
  }
  const currentVersion = Number(snap.state_version);
  if (opts.expectedVersion !== undefined && opts.expectedVersion !== currentVersion) {
    throw new LoginBgConflictError(currentVersion, opts.expectedVersion);
  }

  // 4. 単一 D1 batch トランザクション内で「条件付き CAS → 条件付き画像反映 → 条件付き監査記録」を原子実行
  const nextVersion = currentVersion + 1;
  const opId = `op_${crypto.randomUUID().replace(/-/g, '')}`;
  const auditId = `aud_${crypto.randomUUID().replace(/-/g, '')}`;

  const statements = [
    db
      .prepare(
        `UPDATE deck_asset_state
         SET version = ?,
             updated_by_type = ?,
             updated_by_id = ?,
             sha256 = ?,
             updated_at = ?,
             last_op_id = ?
         WHERE asset_key = ?
           AND version = ?
           AND COALESCE(sha256, '') = COALESCE((SELECT sha256 FROM deck_assets WHERE asset_key = ?), '')`
      )
      .bind(
        nextVersion,
        opts.actorType,
        opts.actorId,
        upload.sha256,
        ts,
        opId,
        LOGIN_BG_ASSET_KEY,
        currentVersion,
        LOGIN_BG_ASSET_KEY
      ),
    db
      .prepare(
        `INSERT INTO deck_assets (asset_key, mime_type, data_base64, byte_size, sha256, updated_at)
         SELECT ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM deck_asset_state
           WHERE asset_key = ? AND version = ? AND last_op_id = ?
         )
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
        ts,
        LOGIN_BG_ASSET_KEY,
        nextVersion,
        opId
      ),
    db
      .prepare(
        `INSERT INTO deck_asset_audit
           (id, asset_key, action, version, actor_type, actor_id, mime_type, byte_size, sha256, idempotency_key, signature_nonce, request_hash, created_at)
         SELECT ?, ?, 'set', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM deck_asset_state
           WHERE asset_key = ? AND version = ? AND last_op_id = ?
         )`
      )
      .bind(
        auditId,
        LOGIN_BG_ASSET_KEY,
        nextVersion,
        opts.actorType,
        opts.actorId,
        upload.mimeType,
        upload.byteSize,
        upload.sha256,
        idem,
        nonce,
        requestHash,
        ts,
        LOGIN_BG_ASSET_KEY,
        nextVersion,
        opId
      ),
  ];

  let batchResults: D1Result<unknown>[];
  try {
    batchResults = await db.batch(statements);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      if (idem) {
        const prior = await findIdempotentAudit(db, opts.actorType, opts.actorId, idem);
        if (prior) {
          return resolveIdempotentReplay(db, prior, requestHash);
        }
      }
      if (nonce) {
        const seenNonce = await findReplayNonceAudit(db, opts.actorType, opts.actorId, nonce);
        if (seenNonce) {
          throw new LoginBgReplayError();
        }
      }
      const latest = await readSnapshotRow(db);
      throw new LoginBgConflictError(
        latest && latest.state_version !== null ? Number(latest.state_version) : currentVersion,
        opts.expectedVersion
      );
    }
    throw err;
  }

  if ((batchResults[0]?.meta?.changes ?? 0) !== 1) {
    const latest = await readSnapshotRow(db);
    if (latest && isSnapshotDrifted(latest)) {
      throw new LoginBgStateDriftError();
    }
    throw new LoginBgConflictError(
      latest && latest.state_version !== null ? Number(latest.state_version) : currentVersion,
      opts.expectedVersion
    );
  }

  const newState: LoginBgState = {
    configured: true,
    version: nextVersion,
    mimeType: upload.mimeType,
    byteSize: upload.byteSize,
    sha256: upload.sha256,
    updatedAt: ts,
    updatedByType: opts.actorType,
    updatedById: opts.actorId,
    assetUrl: buildLoginBgUrl({
      mimeType: upload.mimeType,
      byteSize: upload.byteSize,
      sha256: upload.sha256,
      updatedAt: ts,
    }),
  };
  return {
    state: newState,
    idempotentReplay: false,
    appliedVersion: nextVersion,
    appliedAction: 'set',
    appliedSha256: upload.sha256,
  };
}

export async function deleteLoginBackgroundWithAudit(
  db: D1Database,
  opts: {
    actorType: LoginBgActorType;
    actorId: string;
    expectedVersion?: number;
    idempotencyKey?: string | null;
    signatureNonce?: string | null;
    now?: Date;
  }
): Promise<LoginBgMutationResult> {
  const now = opts.now ?? new Date();
  const ts = nowIso(now);
  const idem = opts.idempotencyKey?.trim() || null;
  const nonce = opts.signatureNonce?.trim() || null;
  const requestHash = await computeRequestHash({
    action: 'reset',
    expectedVersion: opts.expectedVersion ?? null,
    mimeType: null,
    sha256: null,
  });

  if (idem) {
    const prior = await findIdempotentAudit(db, opts.actorType, opts.actorId, idem);
    if (prior) {
      return resolveIdempotentReplay(db, prior, requestHash);
    }
  }

  if (nonce) {
    const seenNonce = await findReplayNonceAudit(db, opts.actorType, opts.actorId, nonce);
    if (seenNonce) {
      throw new LoginBgReplayError();
    }
  }

  const snap = await ensureStateSnapshot(db, now);
  if (isSnapshotDrifted(snap)) {
    throw new LoginBgStateDriftError();
  }
  const currentVersion = Number(snap.state_version);
  if (opts.expectedVersion !== undefined && opts.expectedVersion !== currentVersion) {
    throw new LoginBgConflictError(currentVersion, opts.expectedVersion);
  }

  const nextVersion = currentVersion + 1;
  const opId = `op_${crypto.randomUUID().replace(/-/g, '')}`;
  const auditId = `aud_${crypto.randomUUID().replace(/-/g, '')}`;

  const statements = [
    db
      .prepare(
        `UPDATE deck_asset_state
         SET version = ?,
             updated_by_type = ?,
             updated_by_id = ?,
             sha256 = NULL,
             updated_at = ?,
             last_op_id = ?
         WHERE asset_key = ?
           AND version = ?
           AND COALESCE(sha256, '') = COALESCE((SELECT sha256 FROM deck_assets WHERE asset_key = ?), '')`
      )
      .bind(
        nextVersion,
        opts.actorType,
        opts.actorId,
        ts,
        opId,
        LOGIN_BG_ASSET_KEY,
        currentVersion,
        LOGIN_BG_ASSET_KEY
      ),
    db
      .prepare(
        `DELETE FROM deck_assets
         WHERE asset_key = ?
           AND EXISTS (
             SELECT 1 FROM deck_asset_state
             WHERE asset_key = ? AND version = ? AND last_op_id = ?
           )`
      )
      .bind(LOGIN_BG_ASSET_KEY, LOGIN_BG_ASSET_KEY, nextVersion, opId),
    db
      .prepare(
        `INSERT INTO deck_asset_audit
           (id, asset_key, action, version, actor_type, actor_id, mime_type, byte_size, sha256, idempotency_key, signature_nonce, request_hash, created_at)
         SELECT ?, ?, 'reset', ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM deck_asset_state
           WHERE asset_key = ? AND version = ? AND last_op_id = ?
         )`
      )
      .bind(
        auditId,
        LOGIN_BG_ASSET_KEY,
        nextVersion,
        opts.actorType,
        opts.actorId,
        idem,
        nonce,
        requestHash,
        ts,
        LOGIN_BG_ASSET_KEY,
        nextVersion,
        opId
      ),
  ];

  let batchResults: D1Result<unknown>[];
  try {
    batchResults = await db.batch(statements);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      if (idem) {
        const prior = await findIdempotentAudit(db, opts.actorType, opts.actorId, idem);
        if (prior) {
          return resolveIdempotentReplay(db, prior, requestHash);
        }
      }
      if (nonce) {
        const seenNonce = await findReplayNonceAudit(db, opts.actorType, opts.actorId, nonce);
        if (seenNonce) {
          throw new LoginBgReplayError();
        }
      }
      const latest = await readSnapshotRow(db);
      throw new LoginBgConflictError(
        latest && latest.state_version !== null ? Number(latest.state_version) : currentVersion,
        opts.expectedVersion
      );
    }
    throw err;
  }

  if ((batchResults[0]?.meta?.changes ?? 0) !== 1) {
    const latest = await readSnapshotRow(db);
    if (latest && isSnapshotDrifted(latest)) {
      throw new LoginBgStateDriftError();
    }
    throw new LoginBgConflictError(
      latest && latest.state_version !== null ? Number(latest.state_version) : currentVersion,
      opts.expectedVersion
    );
  }

  const newState: LoginBgState = {
    configured: false,
    version: nextVersion,
    mimeType: null,
    byteSize: null,
    sha256: null,
    updatedAt: ts,
    updatedByType: opts.actorType,
    updatedById: opts.actorId,
    assetUrl: null,
  };
  return {
    state: newState,
    idempotentReplay: false,
    appliedVersion: nextVersion,
    appliedAction: 'reset',
    appliedSha256: null,
  };
}

export async function setLoginBackground(
  db: D1Database,
  upload: ValidatedLoginBgUpload,
  now: Date = new Date()
): Promise<LoginBgMeta> {
  try {
    const res = await setLoginBackgroundWithAudit(db, upload, {
      actorType: 'admin',
      actorId: 'admin',
      now,
    });
    return {
      mimeType: upload.mimeType,
      byteSize: upload.byteSize,
      sha256: upload.sha256,
      updatedAt: res.state.updatedAt ?? nowIso(now),
      updatedByType: 'admin',
      updatedById: 'admin',
    };
  } catch (err) {
    // 0007 未適用（deck_asset_state / deck_asset_audit テーブル不在）の特定ケースのみ旧保存へフォールバックし、
    // CAS 競合・状態不一致・監査書き込みエラーは絶対に迂回しない
    if (!isMissingAuditSchemaError(err)) {
      throw err;
    }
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
}

export async function deleteLoginBackground(db: D1Database): Promise<void> {
  try {
    await deleteLoginBackgroundWithAudit(db, {
      actorType: 'admin',
      actorId: 'admin',
    });
  } catch (err) {
    if (!isMissingAuditSchemaError(err)) {
      throw err;
    }
    await db
      .prepare(`DELETE FROM deck_assets WHERE asset_key = ?`)
      .bind(LOGIN_BG_ASSET_KEY)
      .run();
  }
}

export const LOGIN_BG_CACHE_MAX_AGE_SECONDS = 86400; // 24時間（ブラウザ専用の private キャッシュ）
export const LOGIN_BG_HASH_PATTERN = /^[a-f0-9]{64}$/;

export function buildLoginBgUrl(meta: LoginBgMeta | null): string | null {
  if (!meta) return null;
  const ver = meta.sha256.trim().toLowerCase();
  return LOGIN_BG_HASH_PATTERN.test(ver)
    ? `/deck/assets/login-bg?v=${ver}`
    : '/deck/assets/login-bg';
}
