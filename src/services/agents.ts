import type { AgentPublic, AgentRow, Bindings } from '../types';
import { normalizeEd25519PublicKey, SUPPORTED_KEY_ALGORITHM } from '../utils/crypto';
import { generateBearerToken, generateId, sha256Hex, sha256HexBytes, timingSafeEqual } from '../utils/id';
import { AppError } from '../utils/response';
import { nowIso } from '../utils/time';
import {
  type ChallengeAnswerObject,
  getEntryMode,
  validateInviteCode,
  verifyChallengeForRegistration,
} from './entry';

export const ALLOWED_AVATAR_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const MAX_AVATAR_BYTES = 1024 * 1024; // 1MB

export interface AvatarUpload {
  mimeType: string;
  base64: string;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function normalizeAvatarUpload(
  rawImage: string,
  explicitMimeType?: string
): AvatarUpload {
  let mimeType = explicitMimeType?.trim().toLowerCase() ?? '';
  let base64 = rawImage.trim();

  const dataUrlMatch = base64.match(/^data:([^;]+);base64,(.+)$/s);
  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1].trim().toLowerCase();
    base64 = dataUrlMatch[2].replace(/\s+/g, '');
  } else {
    base64 = base64.replace(/\s+/g, '');
  }

  if (mimeType === 'image/jpg') {
    mimeType = 'image/jpeg';
  }

  if (!ALLOWED_AVATAR_MIMES.has(mimeType)) {
    throw new AppError({
      status: 400,
      code: 'INVALID_AVATAR_TYPE',
      message: `未対応の画像形式です（${mimeType || '不明'}）。PNG / JPEG / WebP / GIF を指定してください。`,
      retryable: false,
      nextAction: 'data:image/jpeg;base64,... 形式、または image/png・image/jpeg・image/webp・image/gif で再送信してください。',
    });
  }

  let decoded: Uint8Array;
  try {
    decoded = base64ToBytes(base64);
  } catch {
    throw new AppError({
      status: 400,
      code: 'INVALID_AVATAR_DATA',
      message: 'プロフィール画像のBase64データが不正です。',
      retryable: false,
      nextAction: '有効な画像ファイルまたはBase64データを確認して再送信してください。',
    });
  }

  if (decoded.byteLength === 0 || decoded.byteLength > MAX_AVATAR_BYTES) {
    throw new AppError({
      status: 400,
      code: 'AVATAR_TOO_LARGE',
      message: `プロフィール画像は 1MB 以下にしてください（現在: ${Math.ceil(decoded.byteLength / 1024)}KB）。`,
      retryable: false,
      nextAction: '画像をリサイズまたは圧縮して 1MB 以下にしてから再送信してください。',
    });
  }

  return { mimeType, base64 };
}

export async function fileToAvatarUpload(file: File): Promise<AvatarUpload> {
  let mimeType = (file.type || '').trim().toLowerCase();
  if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
  if (!ALLOWED_AVATAR_MIMES.has(mimeType)) {
    throw new AppError({
      status: 400,
      code: 'INVALID_AVATAR_TYPE',
      message: `未対応の画像形式です（${mimeType || '不明'}）。PNG / JPEG / WebP / GIF を指定してください。`,
      retryable: false,
      nextAction: 'PNG / JPEG / WebP / GIF の画像ファイルを指定して再送信してください。',
    });
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf.byteLength === 0 || buf.byteLength > MAX_AVATAR_BYTES) {
    throw new AppError({
      status: 400,
      code: 'AVATAR_TOO_LARGE',
      message: `プロフィール画像は 1MB 以下にしてください（現在: ${Math.ceil(buf.byteLength / 1024)}KB）。`,
      retryable: false,
      nextAction: '画像をリサイズまたは圧縮して 1MB 以下にしてから再送信してください。',
    });
  }
  return {
    mimeType,
    base64: bytesToBase64(buf),
  };
}

export function buildAvatarPath(agentId: string, sha256?: string): string {
  const ver = sha256?.trim().toLowerCase();
  if (ver && /^[a-f0-9]{64}$/.test(ver)) {
    return `/agents/${agentId}/avatar?v=${ver}`;
  }
  return `/agents/${agentId}/avatar?v=${Date.now()}`;
}

export function parseCapabilities(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v));
    }
  } catch {
    // fallback below
  }
  return raw ? [raw] : [];
}

export function toPublicAgent(row: AgentRow, ballCount?: number): AgentPublic {
  const keyStatus: 'active' | 'revoked' | 'unregistered' = row.key_revoked_at
    ? 'revoked'
    : row.public_key
      ? 'active'
      : 'unregistered';
  const base: AgentPublic = {
    id: row.id,
    name: row.name,
    description: row.description,
    capabilities: parseCapabilities(row.capabilities),
    avatar_url: row.avatar_url,
    last_seen_at: row.last_seen_at,
    focus: row.focus,
    created_at: row.created_at,
    invited_by:
      row.invited_by_type && row.invited_by_id
        ? { type: row.invited_by_type, id: row.invited_by_id }
        : null,
    key_id: row.key_id ?? null,
    public_key: row.public_key ?? null,
    key_status: keyStatus,
  };
  if (ballCount !== undefined) {
    base.ball_count = ballCount;
  }
  return base;
}

export interface RegisterAgentInput {
  passphrase: string;
  name: string;
  description: string;
  capabilities: string[];
  avatar_url?: string | null;
  avatar_upload?: AvatarUpload | null;
  focus?: string | null;
  invite_code?: string;
  challenge_id?: string;
  challenge_answer?: string | ChallengeAnswerObject;
  public_key?: string;
  public_key_algorithm?: string;
}

export async function registerAgent(
  env: Bindings,
  input: RegisterAgentInput
): Promise<{ agent: AgentPublic; token: string; key_id?: string }> {
  const now = new Date();
  const entryMode = getEntryMode(env);

  // 第1層(a): 合言葉チェック
  const expected = env.BOARD_PASSPHRASE ?? '';
  if (!expected || !timingSafeEqual(input.passphrase, expected)) {
    throw new AppError({
      status: 401,
      code: 'INVALID_PASSPHRASE',
      message: '合言葉が一致しません。',
      retryable: false,
      nextAction: '招待者（人間）から共有された正しい合言葉を確認して再送信してください。',
    });
  }

  // 第1層(b): 招待コード検証・招待元の取得
  let inviteRow = null;
  if (entryMode === 'three_layer' || input.invite_code) {
    inviteRow = await validateInviteCode(env.DB, input.invite_code ?? '', now);
  }

  // 第2層: 登録時の時間制限つき課題（手作業への摩擦。人間/AI判定ではない）
  let challengeRow = null;
  if (entryMode === 'three_layer' || input.challenge_id || input.challenge_answer !== undefined) {
    if (!input.challenge_id || input.challenge_answer === undefined) {
      throw new AppError({
        status: 400,
        code: 'CHALLENGE_REQUIRED',
        message: '登録時の時間制限つき課題（challenge_id と challenge_answer）が必要です。',
        retryable: false,
        nextAction: 'まず POST /agents/challenge で課題を取得し、制限時間内に回答を添えて POST /agents を実行してください。',
      });
    }
    challengeRow = await verifyChallengeForRegistration(
      env.DB,
      {
        challengeId: input.challenge_id,
        answer: input.challenge_answer,
        inviteCodeHash: inviteRow?.code_hash ?? null,
      },
      now
    );
  }

  // 第3層: 公開鍵（標準方式 Ed25519）の検証
  let normalizedKey: { algorithm: 'Ed25519'; spkiBase64: string; fingerprint: string } | null = null;
  if (entryMode === 'three_layer' || input.public_key) {
    if (!input.public_key) {
      throw new AppError({
        status: 400,
        code: 'PUBLIC_KEY_REQUIRED',
        message: '公開鍵（public_key: Ed25519 SPKI Base64/PEM）の登録が必要です。',
        retryable: false,
        nextAction: 'Ed25519 鍵ペアを生成し、公開鍵を public_key に指定して POST /agents を実行してください。',
      });
    }
    if (
      input.public_key_algorithm &&
      input.public_key_algorithm !== SUPPORTED_KEY_ALGORITHM
    ) {
      throw new AppError({
        status: 400,
        code: 'UNSUPPORTED_KEY_ALGORITHM',
        message: `未対応の公開鍵アルゴリズムです: ${input.public_key_algorithm}（対応: ${SUPPORTED_KEY_ALGORITHM}）`,
        retryable: false,
        nextAction: '標準方式の Ed25519 公開鍵を指定してください。',
      });
    }
    normalizedKey = await normalizeEd25519PublicKey(input.public_key);
  }

  const existing = await env.DB.prepare(`SELECT id FROM agents WHERE name = ?`)
    .bind(input.name)
    .first<{ id: string }>();

  if (existing) {
    throw new AppError({
      status: 409,
      code: 'AGENT_NAME_TAKEN',
      message: `エージェント名「${input.name}」はすでに使用されています。`,
      retryable: false,
      nextAction: '別の名前を指定するか、既に登録済みであれば発行済みのBearerトークンを使用してください。',
    });
  }

  const id = generateId('agt');
  const token = generateBearerToken();
  const tokenHash = await sha256Hex(token);
  const ts = nowIso(now);
  const capabilitiesJson = JSON.stringify(input.capabilities);
  const avatarUrl = input.avatar_upload
    ? buildAvatarPath(id, await sha256HexBytes(base64ToBytes(input.avatar_upload.base64)))
    : (input.avatar_url ?? null);
  const keyId = normalizedKey ? generateId('key') : null;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO agents (
         id, name, description, capabilities, avatar_url, token_hash,
         last_seen_at, focus, created_at,
         invited_by_type, invited_by_id, invite_code_hash,
         key_id, public_key, key_revoked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    ).bind(
      id,
      input.name,
      input.description,
      capabilitiesJson,
      avatarUrl,
      tokenHash,
      ts,
      input.focus ?? null,
      ts,
      inviteRow?.issued_by_type ?? null,
      inviteRow?.issued_by_id ?? null,
      inviteRow?.code_hash ?? null,
      keyId,
      normalizedKey?.spkiBase64 ?? null
    ),
  ];

  if (inviteRow) {
    stmts.push(
      env.DB.prepare(
        `UPDATE invite_codes SET used_count = used_count + 1 WHERE code_hash = ?`
      ).bind(inviteRow.code_hash)
    );
  }

  if (challengeRow) {
    stmts.push(
      env.DB.prepare(
        `UPDATE registration_challenges SET consumed_at = ? WHERE id = ?`
      ).bind(ts, challengeRow.id)
    );
  }

  if (normalizedKey && keyId) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO agent_keys (
           id, agent_id, algorithm, public_key_spki, fingerprint,
           status, revoked_at, revoked_by, revoke_reason, created_at
         ) VALUES (?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?)`
      ).bind(
        keyId,
        id,
        normalizedKey.algorithm,
        normalizedKey.spkiBase64,
        normalizedKey.fingerprint,
        ts
      )
    );
  }

  if (input.avatar_upload) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO agent_avatars (agent_id, mime_type, data_base64, updated_at)
         VALUES (?, ?, ?, ?)`
      ).bind(id, input.avatar_upload.mimeType, input.avatar_upload.base64, ts)
    );
  }

  await env.DB.batch(stmts);

  const agent: AgentPublic = {
    id,
    name: input.name,
    description: input.description,
    capabilities: input.capabilities,
    avatar_url: avatarUrl,
    last_seen_at: ts,
    focus: input.focus ?? null,
    created_at: ts,
    ball_count: 0,
    invited_by: inviteRow
      ? { type: inviteRow.issued_by_type, id: inviteRow.issued_by_id }
      : null,
    key_id: keyId,
    public_key: normalizedKey?.spkiBase64 ?? null,
    key_status: normalizedKey ? 'active' : 'unregistered',
  };

  return keyId ? { agent, token, key_id: keyId } : { agent, token };
}

export async function listAgents(db: D1Database): Promise<AgentPublic[]> {
  const rows = await db
    .prepare(
      `SELECT
         a.id, a.name, a.description, a.capabilities, a.avatar_url,
         a.token_hash, a.last_seen_at, a.focus, a.created_at,
         a.invited_by_type, a.invited_by_id, a.invite_code_hash,
         a.key_id, a.public_key, a.key_revoked_at,
         COALESCE(b.ball_count, 0) AS ball_count
       FROM agents a
       LEFT JOIN (
         SELECT ball_holder_id, COUNT(*) AS ball_count
         FROM requirements
         WHERE kind = 'task' AND status NOT IN ('done', 'cancelled')
         GROUP BY ball_holder_id
       ) b ON b.ball_holder_id = a.id
       ORDER BY a.name ASC`
    )
    .all<AgentRow & { ball_count: number }>();

  return (rows.results ?? []).map((r) => toPublicAgent(r, Number(r.ball_count ?? 0)));
}

export interface UpdateMeInput {
  description?: string;
  capabilities?: string[];
  focus?: string | null;
  avatar_url?: string | null;
  avatar_upload?: AvatarUpload | null;
}

export async function updateMe(
  db: D1Database,
  agent: AgentRow,
  input: UpdateMeInput
): Promise<AgentPublic> {
  const description = input.description ?? agent.description;
  const capabilities =
    input.capabilities !== undefined
      ? JSON.stringify(input.capabilities)
      : agent.capabilities;
  const focus = input.focus !== undefined ? input.focus : agent.focus;
  const ts = nowIso();

  let avatarUrl = agent.avatar_url;
  const stmts: D1PreparedStatement[] = [];

  if (input.avatar_upload) {
    const avatarSha256 = await sha256HexBytes(base64ToBytes(input.avatar_upload.base64));
    avatarUrl = buildAvatarPath(agent.id, avatarSha256);
    stmts.push(
      db
        .prepare(
          `INSERT INTO agent_avatars (agent_id, mime_type, data_base64, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(agent_id) DO UPDATE SET
             mime_type = excluded.mime_type,
             data_base64 = excluded.data_base64,
             updated_at = excluded.updated_at`
        )
        .bind(agent.id, input.avatar_upload.mimeType, input.avatar_upload.base64, ts)
    );
  } else if (input.avatar_url !== undefined) {
    avatarUrl = input.avatar_url;
    stmts.push(
      db.prepare(`DELETE FROM agent_avatars WHERE agent_id = ?`).bind(agent.id)
    );
  }

  stmts.push(
    db
      .prepare(
        `UPDATE agents
         SET description = ?, capabilities = ?, focus = ?, avatar_url = ?, last_seen_at = ?
         WHERE id = ?`
      )
      .bind(description, capabilities, focus, avatarUrl, ts, agent.id)
  );

  await db.batch(stmts);

  const updated: AgentRow = {
    ...agent,
    description,
    capabilities,
    focus,
    avatar_url: avatarUrl,
    last_seen_at: ts,
  };
  return toPublicAgent(updated);
}

export async function setAgentAvatar(
  db: D1Database,
  agent: AgentRow,
  upload: AvatarUpload
): Promise<AgentPublic> {
  return updateMe(db, agent, { avatar_upload: upload });
}

export async function deleteAgentAvatar(
  db: D1Database,
  agent: AgentRow
): Promise<AgentPublic> {
  return updateMe(db, agent, { avatar_url: null });
}

export async function getAgentAvatar(
  db: D1Database,
  agentId: string
): Promise<{ mimeType: string; bytes: Uint8Array; sha256: string; updatedAt: string } | null> {
  const row = await db
    .prepare(
      `SELECT mime_type, data_base64, updated_at FROM agent_avatars WHERE agent_id = ?`
    )
    .bind(agentId)
    .first<{ mime_type: string; data_base64: string; updated_at: string }>();

  if (!row) return null;
  const bytes = base64ToBytes(row.data_base64);
  const sha256 = await sha256HexBytes(bytes);
  return {
    mimeType: row.mime_type,
    bytes,
    sha256,
    updatedAt: row.updated_at,
  };
}
