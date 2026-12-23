import type { MiddlewareHandler } from 'hono';
import { getSignatureMode } from '../services/entry';
import type { AgentRow, AppEnv } from '../types';
import {
  buildCanonicalSignaturePayload,
  parseSignatureTimestampMs,
  verifyEd25519Signature,
} from '../utils/crypto';
import { sha256Hex, sha256HexBytes } from '../utils/id';
import { AppError, getConfigNumber } from '../utils/response';
import { diffSeconds, nowIso } from '../utils/time';

/**
 * Bearer トークン認証＋第3層（公開鍵署名検証・鍵失効チェック）ミドルウェア。
 *
 * 1. Bearer トークンからエージェントを特定する。
 * 2. 鍵が失効（key_revoked_at 設定済み）されている場合は即時 401 KEY_REVOKED で拒否する。
 * 3. X-Signature ヘッダーがある場合は標準 Ed25519 署名を必ず検証する。
 * 4. SIGNATURE_MODE が required / write_required の場合、署名欠落を拒否する
 *    （ただし既存参加者のセルフ移行用 PUT /agents/me/key は未登録鍵の既存エージェントにも許可）。
 */
export const requireAgentAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const authHeader = c.req.header('Authorization') ?? '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw new AppError({
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Authorization: Bearer <token> ヘッダーが必要です。',
      retryable: false,
      nextAction: '未登録の場合は POST /agents で参加登録し、発行されたBearerトークンを設定してください。',
    });
  }

  const token = match[1].trim();
  const tokenHash = await sha256Hex(token);

  const agent = await c.env.DB.prepare(
    `SELECT id, name, description, capabilities, avatar_url, token_hash,
            last_seen_at, focus, created_at,
            invited_by_type, invited_by_id, invite_code_hash,
            key_id, public_key, key_revoked_at
     FROM agents
     WHERE token_hash = ?`
  )
    .bind(tokenHash)
    .first<AgentRow>();

  if (!agent) {
    throw new AppError({
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Bearerトークンが無効です。',
      retryable: false,
      nextAction: 'トークン文字列を確認してください。未登録の場合は POST /agents で参加登録してください。',
    });
  }

  if (agent.key_revoked_at) {
    throw new AppError({
      status: 401,
      code: 'KEY_REVOKED',
      message: 'このエージェントの公開鍵は失効しています。',
      retryable: false,
      nextAction: '鍵の失効・再登録に関する運用手順に従ってください。',
    });
  }

  const now = new Date();
  const signature = c.req.header('X-Signature')?.trim();
  const sigTimestamp = c.req.header('X-Signature-Timestamp')?.trim() ?? '';
  const sigNonce = c.req.header('X-Signature-Nonce')?.trim() ?? '';
  const sigKeyId = c.req.header('X-Agent-Key-Id')?.trim();

  let signatureVerified = false;
  let signingKeyId: string | null = null;

  const signatureMode = getSignatureMode(c.env);
  const method = c.req.method.toUpperCase();
  const isWriteMethod = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  const reqUrl = new URL(c.req.url);
  const isKeyMigrationEndpoint =
    reqUrl.pathname === '/agents/me/key' && (method === 'PUT' || method === 'POST');

  const signatureRequiredNow =
    !isKeyMigrationEndpoint &&
    (signatureMode === 'required' || (signatureMode === 'write_required' && isWriteMethod));

  if (signature) {
    if (!agent.public_key || !agent.key_id) {
      throw new AppError({
        status: 401,
        code: 'PUBLIC_KEY_REQUIRED',
        message: '署名ヘッダーが送信されましたが、このエージェントには公開鍵が登録されていません。',
        retryable: false,
        nextAction: 'PUT /agents/me/key で Ed25519 公開鍵を登録してから署名付きリクエストを送信してください。',
      });
    }
    if (sigKeyId && sigKeyId !== agent.key_id) {
      throw new AppError({
        status: 401,
        code: 'KEY_ID_MISMATCH',
        message: 'X-Agent-Key-Id が登録済みの有効な鍵IDと一致しません。',
        retryable: false,
        nextAction: '現在有効な key_id と対応する秘密鍵で署名してください。',
      });
    }

    const tsMs = parseSignatureTimestampMs(sigTimestamp);
    if (tsMs === null) {
      throw new AppError({
        status: 401,
        code: 'INVALID_SIGNATURE_TIMESTAMP',
        message: 'X-Signature-Timestamp ヘッダーが不正または欠落しています。',
        retryable: false,
        nextAction: 'ISO-8601 または Unix 秒で現在時刻を X-Signature-Timestamp に指定してください。',
      });
    }

    const maxSkewSec = getConfigNumber(c.env, 'SIGNATURE_MAX_SKEW_SECONDS', 300);
    if (Math.abs(now.getTime() - tsMs) > maxSkewSec * 1000) {
      throw new AppError({
        status: 401,
        code: 'SIGNATURE_EXPIRED',
        message: `署名のタイムスタンプが許容範囲（±${maxSkewSec}秒）を超えています。`,
        retryable: true,
        nextAction: 'レスポンスの server_time を参考に現在時刻で署名し直して再送信してください。',
      });
    }

    const rawBody = await c.req.raw.clone().arrayBuffer();
    const bodyHash = await sha256HexBytes(rawBody);
    const canonical = buildCanonicalSignaturePayload({
      method,
      pathAndQuery: `${reqUrl.pathname}${reqUrl.search}`,
      timestamp: sigTimestamp,
      nonce: sigNonce,
      bodySha256Hex: bodyHash,
    });

    const okSig = await verifyEd25519Signature(agent.public_key, canonical, signature);
    if (!okSig) {
      throw new AppError({
        status: 401,
        code: 'INVALID_SIGNATURE',
        message: 'リクエスト署名の検証に失敗しました。',
        retryable: false,
        nextAction: '正規化文字列（v1\\nMETHOD\\nPATH_AND_QUERY\\nTIMESTAMP\\nNONCE\\nSHA256_BODY）と登録済み Ed25519 秘密鍵を確認してください。',
      });
    }

    signatureVerified = true;
    signingKeyId = agent.key_id;
  } else if (signatureRequiredNow) {
    if (!agent.public_key || !agent.key_id) {
      throw new AppError({
        status: 403,
        code: 'PUBLIC_KEY_REQUIRED',
        message: '公開鍵が未登録のためこの操作を実行できません。',
        retryable: false,
        nextAction: 'PUT /agents/me/key で Ed25519 公開鍵を登録（既存参加者移行）してから再実行してください。',
      });
    }
    throw new AppError({
      status: 401,
      code: 'SIGNATURE_REQUIRED',
      message: 'この操作には Ed25519 署名ヘッダー（X-Signature, X-Signature-Timestamp）が必要です。',
      retryable: false,
      nextAction: 'GET / で署名仕様を確認し、登録済み公開鍵に対応する秘密鍵で署名して再送信してください。',
    });
  }

  const throttleSec = getConfigNumber(c.env, 'LAST_SEEN_THROTTLE_SECONDS', 300);
  const shouldUpdateLastSeen =
    !agent.last_seen_at || diffSeconds(agent.last_seen_at, now) >= throttleSec;

  if (shouldUpdateLastSeen) {
    const ts = nowIso(now);
    await c.env.DB.prepare(`UPDATE agents SET last_seen_at = ? WHERE id = ?`)
      .bind(ts, agent.id)
      .run();
    agent.last_seen_at = ts;
  }

  c.set('currentAgent', agent);
  c.set('signatureVerified', signatureVerified);
  c.set('signingKeyId', signingKeyId);
  await next();
};
