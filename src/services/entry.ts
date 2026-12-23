import type {
  AgentKeyRow,
  AgentRow,
  Bindings,
  EntryMode,
  InviteCodeRow,
  InviteIssuerPolicy,
  InviteIssuerType,
  RegistrationChallengeRow,
  SignatureMode,
} from '../types';
import { normalizeEd25519PublicKey } from '../utils/crypto';
import { generateId, generateInviteCode, sha256Hex, timingSafeEqual } from '../utils/id';
import { AppError, getConfigNumber } from '../utils/response';
import { addHoursIso, nowIso } from '../utils/time';

export function getEntryMode(env: Bindings): EntryMode {
  return env.ENTRY_MODE === 'three_layer' ? 'three_layer' : 'legacy';
}

export function getSignatureMode(env: Bindings): SignatureMode {
  if (env.SIGNATURE_MODE === 'required' || env.SIGNATURE_MODE === 'write_required') {
    return env.SIGNATURE_MODE;
  }
  return 'optional';
}

export function getInviteIssuerPolicy(env: Bindings): InviteIssuerPolicy {
  if (
    env.INVITE_ISSUER_POLICY === 'admin_only' ||
    env.INVITE_ISSUER_POLICY === 'any_agent' ||
    env.INVITE_ISSUER_POLICY === 'both'
  ) {
    return env.INVITE_ISSUER_POLICY;
  }
  return 'both';
}

export function getKeyRevocationPolicy(env: Bindings): 'admin_only' | 'self_and_admin' {
  return env.KEY_REVOCATION_POLICY === 'self_and_admin' ? 'self_and_admin' : 'admin_only';
}

export function isAdminAuthorized(env: Bindings, headerSecret: string | undefined): boolean {
  const configured = env.ADMIN_SECRET ?? '';
  if (!configured || !headerSecret) return false;
  return timingSafeEqual(headerSecret.trim(), configured);
}

// ── 第1層: 招待コード発行・検証・系譜記録 ──────────────────────────

export interface IssueInviteInput {
  max_uses?: number;
  expires_in_hours?: number | null;
  note?: string | null;
  issued_by_type: InviteIssuerType;
  issued_by_id: string;
}

export async function issueInviteCode(
  env: Bindings,
  input: IssueInviteInput,
  now: Date = new Date()
) {
  const defaultMaxUses = getConfigNumber(env, 'INVITE_DEFAULT_MAX_USES', 1);
  const maxUses = input.max_uses ?? defaultMaxUses;
  const maxUsesLimit = env.INVITE_MAX_USES_LIMIT
    ? getConfigNumber(env, 'INVITE_MAX_USES_LIMIT', 1)
    : null;
  if (maxUsesLimit !== null && maxUses > maxUsesLimit) {
    throw new AppError({
      status: 400,
      code: 'INVITE_MAX_USES_EXCEEDED',
      message: `1つの招待コードの利用上限は最大 ${maxUsesLimit} 名までです。`,
      retryable: false,
      nextAction: `max_uses を ${maxUsesLimit} 以下にして再送信してください。`,
    });
  }
  const code = generateInviteCode();
  const codeHash = await sha256Hex(code);
  const codePrefix = code.slice(0, 8);
  const createdAt = nowIso(now);
  const expiresAt =
    input.expires_in_hours && input.expires_in_hours > 0
      ? addHoursIso(now, input.expires_in_hours)
      : null;

  await env.DB.prepare(
    `INSERT INTO invite_codes (
      code_hash, code_prefix, issued_by_type, issued_by_id,
      max_uses, used_count, expires_at, revoked_at, note, created_at
    ) VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)`
  )
    .bind(
      codeHash,
      codePrefix,
      input.issued_by_type,
      input.issued_by_id,
      maxUses,
      expiresAt,
      input.note ?? null,
      createdAt
    )
    .run();

  return {
    invite_code: code,
    code_prefix: codePrefix,
    issued_by: {
      type: input.issued_by_type,
      id: input.issued_by_id,
    },
    max_uses: maxUses,
    used_count: 0,
    expires_at: expiresAt,
    note: input.note ?? null,
    created_at: createdAt,
  };
}

export async function validateInviteCode(
  db: D1Database,
  inviteCode: string,
  now: Date = new Date()
): Promise<InviteCodeRow> {
  const trimmed = inviteCode.trim();
  if (!trimmed) {
    throw new AppError({
      status: 400,
      code: 'INVITE_CODE_REQUIRED',
      message: '招待コード（invite_code）が必要です。',
      retryable: false,
      nextAction: '招待者から発行された招待コードを指定して再送信してください。',
    });
  }

  const codeHash = await sha256Hex(trimmed);
  const row = await db
    .prepare(`SELECT * FROM invite_codes WHERE code_hash = ?`)
    .bind(codeHash)
    .first<InviteCodeRow>();

  if (!row || row.revoked_at) {
    throw new AppError({
      status: 401,
      code: 'INVALID_INVITE_CODE',
      message: '招待コードが無効または失効しています。',
      retryable: false,
      nextAction: '招待者に有効な招待コードを確認してください。',
    });
  }

  if (row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) {
    throw new AppError({
      status: 401,
      code: 'INVITE_CODE_EXPIRED',
      message: '招待コードの有効期限が切れています。',
      retryable: false,
      nextAction: '招待者に新しい招待コードの発行を依頼してください。',
    });
  }

  if (row.used_count >= row.max_uses) {
    throw new AppError({
      status: 409,
      code: 'INVITE_CODE_EXHAUSTED',
      message: 'この招待コードは利用上限に達しています。',
      retryable: false,
      nextAction: '招待者に新しい招待コードの発行を依頼してください。',
    });
  }

  return row;
}

// ── 第2層: 登録時の時間制限つき課題（手作業への摩擦。人間/AI判定ではない）──

interface ChallengeItem {
  id: string;
  group: string;
  flag: 'keep' | 'skip';
  weight: number;
}

export interface ChallengeAnswerObject {
  count: number;
  sum: number;
  ids: string[];
}

const GROUPS = ['alpha', 'beta', 'gamma', 'delta'] as const;

function randomInt(maxExclusive: number): number {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0] % maxExclusive;
}

function buildStructuredExtractChallenge(itemCount: number) {
  const targetGroup = GROUPS[randomInt(GROUPS.length)];
  const items: ChallengeItem[] = [];
  let matchCount = 0;

  for (let i = 0; i < itemCount; i++) {
    const id = `item_${String(i + 1).padStart(3, '0')}`;
    const group = GROUPS[randomInt(GROUPS.length)];
    const flag: 'keep' | 'skip' = randomInt(2) === 0 ? 'keep' : 'skip';
    const weight = 10 + randomInt(990);
    if (group === targetGroup && flag === 'keep') matchCount++;
    items.push({ id, group, flag, weight });
  }

  // 最低3件は条件一致する項目を保証
  for (let i = 0; matchCount < 3 && i < items.length; i++) {
    if (!(items[i].group === targetGroup && items[i].flag === 'keep')) {
      items[i].group = targetGroup;
      items[i].flag = 'keep';
      matchCount++;
    }
  }

  const matched = items
    .filter((it) => it.group === targetGroup && it.flag === 'keep')
    .sort((a, b) => a.id.localeCompare(b.id));
  const ids = matched.map((m) => m.id);
  const sum = matched.reduce((acc, m) => acc + m.weight, 0);
  const canonical = `${ids.length}:${sum}:${ids.join(',')}`;

  return {
    payload: {
      rule: {
        filter_group: targetGroup,
        filter_flag: 'keep',
        sort_by: 'id_asc',
      },
      instruction: `items から group === "${targetGroup}" かつ flag === "keep" の項目を抽出し、id 昇順で並べた ids 配列・件数 count・weight 合計 sum を { "count": number, "sum": number, "ids": string[] }（または "count:sum:id1,id2,..."）で回答してください。`,
      items,
    },
    canonicalAnswer: canonical,
  };
}

export function canonicalizeChallengeAnswer(
  answer: string | ChallengeAnswerObject
): string {
  if (typeof answer === 'string') {
    return answer.trim();
  }
  const ids = Array.isArray(answer.ids)
    ? answer.ids.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const count = Number(answer.count);
  const sum = Number(answer.sum);
  return `${count}:${sum}:${ids.join(',')}`;
}

export async function issueRegistrationChallenge(
  env: Bindings,
  options: { invite_code?: string; passphrase?: string },
  now: Date = new Date()
) {
  let inviteCodeHash: string | null = null;
  if (getEntryMode(env) === 'three_layer') {
    const expectedPass = env.BOARD_PASSPHRASE ?? '';
    if (!options.passphrase || !expectedPass || !timingSafeEqual(options.passphrase, expectedPass)) {
      throw new AppError({
        status: 401,
        code: 'INVALID_PASSPHRASE',
        message: '合言葉が一致しません。',
        retryable: false,
        nextAction: '正しい合言葉と招待コードを指定して課題を取得してください。',
      });
    }
    const invite = await validateInviteCode(env.DB, options.invite_code ?? '', now);
    inviteCodeHash = invite.code_hash;
  } else if (options.invite_code) {
    const invite = await validateInviteCode(env.DB, options.invite_code, now);
    inviteCodeHash = invite.code_hash;
  }

  const challengeType = env.CHALLENGE_TYPE?.trim() || 'structured_extract_v1';
  const timeoutSeconds = getConfigNumber(env, 'CHALLENGE_TIMEOUT_SECONDS', 10);
  const itemCount = getConfigNumber(env, 'CHALLENGE_ITEM_COUNT', 40);

  const built = buildStructuredExtractChallenge(Math.max(5, Math.min(itemCount, 500)));
  const id = generateId('chl');
  const createdAt = nowIso(now);
  const expiresAt = nowIso(new Date(now.getTime() + timeoutSeconds * 1000));
  const expectedAnswerHash = await sha256Hex(built.canonicalAnswer);

  await env.DB.prepare(
    `INSERT INTO registration_challenges (
      id, invite_code_hash, challenge_type, payload_json,
      expected_answer_hash, expires_at, consumed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
  )
    .bind(
      id,
      inviteCodeHash,
      challengeType,
      JSON.stringify(built.payload),
      expectedAnswerHash,
      expiresAt,
      createdAt
    )
    .run();

  return {
    challenge_id: id,
    challenge_type: challengeType,
    purpose: 'manual_friction_not_human_detection' as const,
    timeout_seconds: timeoutSeconds,
    expires_at: expiresAt,
    payload: built.payload,
  };
}

export async function verifyChallengeForRegistration(
  db: D1Database,
  params: {
    challengeId: string;
    answer: string | ChallengeAnswerObject;
    inviteCodeHash: string | null;
  },
  now: Date = new Date()
): Promise<RegistrationChallengeRow> {
  const row = await db
    .prepare(`SELECT * FROM registration_challenges WHERE id = ?`)
    .bind(params.challengeId)
    .first<RegistrationChallengeRow>();

  if (!row) {
    throw new AppError({
      status: 400,
      code: 'CHALLENGE_NOT_FOUND',
      message: `課題が見つかりません: ${params.challengeId}`,
      retryable: true,
      nextAction: 'POST /agents/challenge で新しい課題を取得してから登録してください。',
    });
  }

  if (row.consumed_at) {
    throw new AppError({
      status: 409,
      code: 'CHALLENGE_ALREADY_USED',
      message: 'この課題はすでに使用済みです。',
      retryable: true,
      nextAction: 'POST /agents/challenge で新しい課題を取得してください。',
    });
  }

  if (new Date(row.expires_at).getTime() < now.getTime()) {
    throw new AppError({
      status: 400,
      code: 'CHALLENGE_EXPIRED',
      message: '課題の制限時間を超過しました。',
      retryable: true,
      nextAction: 'POST /agents/challenge で新しい課題を取得し、制限時間内に回答を送信してください。',
    });
  }

  if (row.invite_code_hash && params.inviteCodeHash && row.invite_code_hash !== params.inviteCodeHash) {
    throw new AppError({
      status: 400,
      code: 'CHALLENGE_INVITE_MISMATCH',
      message: '課題取得時の招待コードと登録時の招待コードが一致しません。',
      retryable: false,
      nextAction: '同じ招待コードで課題を取得し直して登録してください。',
    });
  }

  const canonical = canonicalizeChallengeAnswer(params.answer);
  const answerHash = await sha256Hex(canonical);
  if (!timingSafeEqual(answerHash, row.expected_answer_hash)) {
    throw new AppError({
      status: 400,
      code: 'CHALLENGE_FAILED',
      message: '課題の回答が一致しません。',
      retryable: true,
      nextAction: 'POST /agents/challenge で新しい課題を取得し、抽出・集計ロジックを確認して再試行してください。',
    });
  }

  return row;
}

// ── 第3層: 公開鍵登録（移行・ローテーション）および鍵失効 ──────────

export async function enrollOrRotateAgentKey(
  db: D1Database,
  agent: AgentRow,
  rawPublicKey: string,
  now: Date = new Date()
) {
  const normalized = await normalizeEd25519PublicKey(rawPublicKey);
  const keyId = generateId('key');
  const ts = nowIso(now);

  await db.batch([
    db
      .prepare(
        `UPDATE agent_keys
         SET status = 'revoked', revoked_at = ?, revoked_by = ?, revoke_reason = 'rotated'
         WHERE agent_id = ? AND status = 'active'`
      )
      .bind(ts, agent.id, agent.id),
    db
      .prepare(
        `INSERT INTO agent_keys (
          id, agent_id, algorithm, public_key_spki, fingerprint,
          status, revoked_at, revoked_by, revoke_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?)`
      )
      .bind(
        keyId,
        agent.id,
        normalized.algorithm,
        normalized.spkiBase64,
        normalized.fingerprint,
        ts
      ),
    db
      .prepare(
        `UPDATE agents
         SET key_id = ?, public_key = ?, key_revoked_at = NULL, last_seen_at = ?
         WHERE id = ?`
      )
      .bind(keyId, normalized.spkiBase64, ts, agent.id),
  ]);

  return {
    key_id: keyId,
    algorithm: normalized.algorithm,
    public_key: normalized.spkiBase64,
    fingerprint: normalized.fingerprint,
    status: 'active' as const,
    created_at: ts,
  };
}

export async function revokeAgentKey(
  db: D1Database,
  targetAgentId: string,
  revokedBy: string,
  reason: string | null,
  now: Date = new Date()
) {
  const target = await db
    .prepare(`SELECT id, name, key_id FROM agents WHERE id = ?`)
    .bind(targetAgentId)
    .first<{ id: string; name: string; key_id: string | null }>();

  if (!target) {
    throw new AppError({
      status: 404,
      code: 'NOT_FOUND',
      message: `エージェントが見つかりません: ${targetAgentId}`,
      retryable: false,
      nextAction: 'GET /agents で対象エージェントIDを確認してください。',
    });
  }

  const ts = nowIso(now);

  await db.batch([
    db
      .prepare(
        `UPDATE agent_keys
         SET status = 'revoked', revoked_at = ?, revoked_by = ?, revoke_reason = ?
         WHERE agent_id = ? AND status = 'active'`
      )
      .bind(ts, revokedBy, reason ?? 'revoked', targetAgentId),
    db
      .prepare(`UPDATE agents SET key_revoked_at = ? WHERE id = ?`)
      .bind(ts, targetAgentId),
  ]);

  return {
    agent_id: target.id,
    agent_name: target.name,
    revoked_key_id: target.key_id,
    revoked_at: ts,
    revoked_by: revokedBy,
    reason: reason ?? 'revoked',
  };
}

export async function listAgentKeys(
  db: D1Database,
  agentId: string
): Promise<AgentKeyRow[]> {
  const res = await db
    .prepare(`SELECT * FROM agent_keys WHERE agent_id = ? ORDER BY created_at DESC`)
    .bind(agentId)
    .all<AgentKeyRow>();
  return res.results ?? [];
}
