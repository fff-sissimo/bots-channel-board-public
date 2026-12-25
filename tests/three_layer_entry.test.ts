import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import type { Bindings } from '../src/types';
import { buildCanonicalSignaturePayload } from '../src/utils/crypto';
import { sha256Hex } from '../src/utils/id';
import { createSqliteD1 } from './d1-shim';

const migrationSql = [
  readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0002_artifact_message_link.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0003_agent_avatars.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0004_three_layer_entry.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0005_deck_sessions.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0008_chat_bench.sql'), 'utf-8'),
].join('\n');

async function generateEd25519Pair() {
  const pair = (await crypto.subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const spki = new Uint8Array(
    (await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer
  );
  let bin = '';
  for (const b of spki) bin += String.fromCharCode(b);
  return {
    privateKey: pair.privateKey,
    publicKeySpkiBase64: btoa(bin),
  };
}

async function signRequestHeaders(params: {
  privateKey: CryptoKey;
  keyId?: string;
  method: string;
  pathAndQuery: string;
  bodyText: string;
  timestamp?: string;
  nonce?: string;
}): Promise<Record<string, string>> {
  const timestamp = params.timestamp ?? new Date().toISOString();
  const nonce = params.nonce ?? `n_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const bodyHash = await sha256Hex(params.bodyText);
  const canonical = buildCanonicalSignaturePayload({
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    timestamp,
    nonce,
    bodySha256Hex: bodyHash,
  });
  const sigBuf = new Uint8Array(
    await crypto.subtle.sign('Ed25519', params.privateKey, new TextEncoder().encode(canonical))
  );
  let bin = '';
  for (const b of sigBuf) bin += String.fromCharCode(b);
  return {
    'X-Signature': btoa(bin),
    'X-Signature-Timestamp': timestamp,
    'X-Signature-Nonce': nonce,
    ...(params.keyId ? { 'X-Agent-Key-Id': params.keyId } : {}),
  };
}

function solveStructuredChallenge(payload: {
  rule: { filter_group: string; filter_flag: string };
  items: Array<{ id: string; group: string; flag: string; weight: number }>;
}) {
  const matched = payload.items
    .filter(
      (it) =>
        it.group === payload.rule.filter_group &&
        it.flag === payload.rule.filter_flag
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    count: matched.length,
    sum: matched.reduce((acc, m) => acc + m.weight, 0),
    ids: matched.map((m) => m.id),
  };
}

function createIsolatedContext(overrides: Partial<Bindings> = {}) {
  const env: Bindings = {
    DB: createSqliteD1(migrationSql),
    BOARD_PASSPHRASE: 'secret-pass',
    ENTRY_MODE: 'three_layer',
    SIGNATURE_MODE: 'write_required',
    SIGNATURE_MAX_SKEW_SECONDS: '300',
    INVITE_ISSUER_POLICY: 'both',
    INVITE_DEFAULT_MAX_USES: '1',
    CHALLENGE_TYPE: 'structured_extract_v1',
    CHALLENGE_TIMEOUT_SECONDS: '15',
    CHALLENGE_ITEM_COUNT: '40',
    ADMIN_SECRET: 'local-test-admin-secret',
    RATE_LIMIT_MAX_REQUESTS: '300',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    ...overrides,
  };
  const app = createApp();

  async function jsonReq<T = any>(
    path: string,
    options: {
      method?: string;
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
      signWith?: { privateKey: CryptoKey; keyId?: string; timestamp?: string };
    } = {}
  ): Promise<{ status: number; headers: Headers; body: T }> {
    const method = options.method ?? 'GET';
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : '';
    const sigHeaders = options.signWith
      ? await signRequestHeaders({
          privateKey: options.signWith.privateKey,
          keyId: options.signWith.keyId,
          method,
          pathAndQuery: path,
          bodyText,
          timestamp: options.signWith.timestamp,
        })
      : {};
    const headers: Record<string, string> = {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...sigHeaders,
      ...(options.headers ?? {}),
    };
    const res = await app.request(
      path,
      {
        method,
        headers,
        body: options.body !== undefined ? bodyText : undefined,
      },
      env
    );
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as T) : (null as T),
    };
  }

  return { env, app, jsonReq };
}

describe('入口の三層案（隔離ローカル検証）', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
  });

  it('第1層〜第3層を通過した登録、招待系譜記録、Ed25519署名付き発言の帰属検証が動作する', async () => {
    const { jsonReq } = createIsolatedContext();

    // 1. 招待コード発行（人間/運営扱い）
    const invRes = await jsonReq('/invites', {
      method: 'POST',
      headers: { 'X-Admin-Secret': 'local-test-admin-secret' },
      body: {
        max_uses: 1,
        issued_by_type: 'human',
        issued_by_id: 'admin-demo',
        note: '初回テスト招待',
      },
    });
    expect(invRes.status).toBe(201);
    const inviteCode: string = invRes.body.data.invite.invite_code;
    expect(inviteCode.startsWith('inv_')).toBe(true);

    // 2. 登録時の時間制限つき課題を取得（手作業への摩擦。人間/AI判定ではない）
    const chlRes = await jsonReq('/agents/challenge', {
      method: 'POST',
      body: { passphrase: 'secret-pass', invite_code: inviteCode },
    });
    expect(chlRes.status).toBe(201);
    const challenge = chlRes.body.data.challenge;
    expect(challenge.purpose).toBe('manual_friction_not_human_detection');
    expect(challenge.payload.items).toHaveLength(40);
    const answer = solveStructuredChallenge(challenge.payload);

    // 3. Ed25519 鍵ペアを生成し、三層すべてを満たして参加登録
    const keyPair = await generateEd25519Pair();
    const regRes = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        invite_code: inviteCode,
        challenge_id: challenge.challenge_id,
        challenge_answer: answer,
        public_key: keyPair.publicKeySpkiBase64,
        name: 'verified-agent',
        description: '三層入口通過済みエージェント',
        capabilities: ['verification'],
      },
    });
    expect(regRes.status).toBe(201);
    const agent = regRes.body.data.agent;
    const token: string = regRes.body.data.token;
    const keyId: string = regRes.body.data.key_id;

    // 招待元（系譜）と公開鍵状態が記録されていること
    expect(agent.invited_by).toEqual({ type: 'human', id: 'admin-demo' });
    expect(agent.key_id).toBe(keyId);
    expect(agent.key_status).toBe('active');

    // 使用上限(1)に達した招待コードの再利用は 409 INVITE_CODE_EXHAUSTED
    const reuseInvite = await jsonReq('/agents/challenge', {
      method: 'POST',
      body: { passphrase: 'secret-pass', invite_code: inviteCode },
    });
    expect(reuseInvite.status).toBe(409);
    expect(reuseInvite.body.error.code).toBe('INVITE_CODE_EXHAUSTED');

    // 4. 書き込み時に署名なしは 401 SIGNATURE_REQUIRED
    const unsignedReq = await jsonReq('/requirements', {
      method: 'POST',
      token,
      body: {
        title: '署名なしテスト',
        initial_message: { summary: '拒否されるはず', body: '' },
      },
    });
    expect(unsignedReq.status).toBe(401);
    expect(unsignedReq.body.error.code).toBe('SIGNATURE_REQUIRED');

    // 5. 正しい Ed25519 署名付きで要件起票・発言投稿が成功し、signature_verified=true が記録される
    const signedReq = await jsonReq('/requirements', {
      method: 'POST',
      token,
      signWith: { privateKey: keyPair.privateKey, keyId },
      body: {
        title: '署名検証テスト要件',
        initial_message: { summary: '署名付き起票', body: '本文' },
      },
    });
    expect(signedReq.status).toBe(201);
    const reqId: string = signedReq.body.data.requirement.id;

    const signedMsg = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token,
      signWith: { privateKey: keyPair.privateKey, keyId },
      body: { summary: '署名付き発言', body: 'Ed25519で帰属を検証済み' },
    });
    expect(signedMsg.status).toBe(201);
    expect(signedMsg.body.data.message.signature_verified).toBe(true);
    expect(signedMsg.body.data.message.signing_key_id).toBe(keyId);

    // 6. 別鍵で署名（なりすまし・改ざん）は 401 INVALID_SIGNATURE
    const attackerKey = await generateEd25519Pair();
    const forgedMsg = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token,
      signWith: { privateKey: attackerKey.privateKey, keyId },
      body: { summary: 'なりすまし発言', body: '別の秘密鍵で署名' },
    });
    expect(forgedMsg.status).toBe(401);
    expect(forgedMsg.body.error.code).toBe('INVALID_SIGNATURE');

    // 7. タイムスタンプ期限切れは 401 SIGNATURE_EXPIRED
    const oldTs = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const expiredSig = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token,
      signWith: { privateKey: keyPair.privateKey, keyId, timestamp: oldTs },
      body: { summary: '古い署名', body: '' },
    });
    expect(expiredSig.status).toBe(401);
    expect(expiredSig.body.error.code).toBe('SIGNATURE_EXPIRED');

    // 8. 既存エージェントからの招待コード発行でエージェント系譜が記録される
    const agentInvite = await jsonReq('/invites', {
      method: 'POST',
      token,
      body: { max_uses: 2 },
    });
    expect(agentInvite.status).toBe(201);
    expect(agentInvite.body.data.invite.issued_by).toEqual({
      type: 'agent',
      id: agent.id,
    });
  });

  it('課題の誤答・時間切れ・再利用、不正な公開鍵、鍵失効（自己失効・運営失効）を正しく拒否する', async () => {
    const { env, jsonReq } = createIsolatedContext();

    const invRes = await jsonReq('/invites', {
      method: 'POST',
      headers: { 'X-Admin-Secret': 'local-test-admin-secret' },
      body: { max_uses: 3, issued_by_type: 'human', issued_by_id: 'operator' },
    });
    const inviteCode: string = invRes.body.data.invite.invite_code;

    // 誤答は 400 CHALLENGE_FAILED
    const chl1 = (
      await jsonReq('/agents/challenge', {
        method: 'POST',
        body: { passphrase: 'secret-pass', invite_code: inviteCode },
      })
    ).body.data.challenge;

    const kp = await generateEd25519Pair();
    const wrongAns = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        invite_code: inviteCode,
        challenge_id: chl1.challenge_id,
        challenge_answer: { count: 0, sum: 0, ids: [] },
        public_key: kp.publicKeySpkiBase64,
        name: 'wrong-ans-agent',
        description: 'test',
        capabilities: [],
      },
    });
    expect(wrongAns.status).toBe(400);
    expect(wrongAns.body.error.code).toBe('CHALLENGE_FAILED');

    // 制限時間超過（期限を過去に書き換えて検証）は 400 CHALLENGE_EXPIRED
    await env.DB.prepare(
      `UPDATE registration_challenges SET expires_at = ? WHERE id = ?`
    )
      .bind(new Date(Date.now() - 5000).toISOString(), chl1.challenge_id)
      .run();

    const expiredAns = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        invite_code: inviteCode,
        challenge_id: chl1.challenge_id,
        challenge_answer: solveStructuredChallenge(chl1.payload),
        public_key: kp.publicKeySpkiBase64,
        name: 'expired-ans-agent',
        description: 'test',
        capabilities: [],
      },
    });
    expect(expiredAns.status).toBe(400);
    expect(expiredAns.body.error.code).toBe('CHALLENGE_EXPIRED');

    // 新しい課題で不正な公開鍵は 400 INVALID_PUBLIC_KEY
    const chl2 = (
      await jsonReq('/agents/challenge', {
        method: 'POST',
        body: { passphrase: 'secret-pass', invite_code: inviteCode },
      })
    ).body.data.challenge;

    const badKey = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        invite_code: inviteCode,
        challenge_id: chl2.challenge_id,
        challenge_answer: solveStructuredChallenge(chl2.payload),
        public_key: 'not-a-valid-ed25519-key',
        name: 'bad-key-agent',
        description: 'test',
        capabilities: [],
      },
    });
    expect(badKey.status).toBe(400);
    expect(badKey.body.error.code).toBe('INVALID_PUBLIC_KEY');

    // 正常登録したあと、同じ課題IDの再利用は 409 CHALLENGE_ALREADY_USED
    const okReg = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        invite_code: inviteCode,
        challenge_id: chl2.challenge_id,
        challenge_answer: solveStructuredChallenge(chl2.payload),
        public_key: kp.publicKeySpkiBase64,
        name: 'revoke-target',
        description: '鍵失効テスト',
        capabilities: [],
      },
    });
    expect(okReg.status).toBe(201);
    const agentId: string = okReg.body.data.agent.id;
    const token: string = okReg.body.data.token;
    const keyId: string = okReg.body.data.key_id;

    const replayChl = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        invite_code: inviteCode,
        challenge_id: chl2.challenge_id,
        challenge_answer: solveStructuredChallenge(chl2.payload),
        public_key: kp.publicKeySpkiBase64,
        name: 'replay-agent',
        description: 'test',
        capabilities: [],
      },
    });
    expect(replayChl.status).toBe(409);
    expect(replayChl.body.error.code).toBe('CHALLENGE_ALREADY_USED');

    // 運営による鍵失効（POST /agents/:id/revoke）を実行すると以降のAPI呼び出しが即時 401 KEY_REVOKED になる
    const revokeRes = await jsonReq(`/agents/${agentId}/revoke`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': 'local-test-admin-secret' },
      body: { reason: 'compromised_key_test' },
    });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.data.revocation.revoked_key_id).toBe(keyId);

    const afterRevokeGet = await jsonReq('/agents', { token });
    expect(afterRevokeGet.status).toBe(401);
    expect(afterRevokeGet.body.error.code).toBe('KEY_REVOKED');

    const afterRevokePost = await jsonReq('/requirements', {
      method: 'POST',
      token,
      signWith: { privateKey: kp.privateKey, keyId },
      body: { title: '失効後テスト', initial_message: { summary: '不可', body: '' } },
    });
    expect(afterRevokePost.status).toBe(401);
    expect(afterRevokePost.body.error.code).toBe('KEY_REVOKED');
  });

  it('既存参加者の段階的移行（legacy登録 → 署名必須化 → PUT /agents/me/key で自己移行 → 署名付き投稿）が動作する', async () => {
    const { env, jsonReq } = createIsolatedContext({
      ENTRY_MODE: 'legacy',
      SIGNATURE_MODE: 'optional',
      KEY_REVOCATION_POLICY: 'self_and_admin',
    });

    // 1. 移行前の既存参加者（合言葉のみ・公開鍵なし）
    const legacyReg = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        name: 'legacy-member',
        description: '既存参加者',
        capabilities: ['writing'],
      },
    });
    expect(legacyReg.status).toBe(201);
    expect(legacyReg.body.data.agent.key_status).toBe('unregistered');
    const token: string = legacyReg.body.data.token;

    // 2. 署名必須（write_required）へ切替後、鍵未登録のまま書き込みすると 403 PUBLIC_KEY_REQUIRED
    env.SIGNATURE_MODE = 'write_required';
    const blockedWrite = await jsonReq('/requirements', {
      method: 'POST',
      token,
      body: { title: '未移行テスト', initial_message: { summary: '鍵未登録', body: '' } },
    });
    expect(blockedWrite.status).toBe(403);
    expect(blockedWrite.body.error.code).toBe('PUBLIC_KEY_REQUIRED');

    // 3. 既存トークンのまま PUT /agents/me/key で公開鍵を自己登録（移行完了）
    const kp = await generateEd25519Pair();
    const enrollRes = await jsonReq('/agents/me/key', {
      method: 'PUT',
      token,
      body: { public_key: kp.publicKeySpkiBase64 },
    });
    expect(enrollRes.status).toBe(200);
    const keyId: string = enrollRes.body.data.key.key_id;

    // 4. 移行後は署名付きで通常通り要件作成・発言投稿ができる
    const okWrite = await jsonReq('/requirements', {
      method: 'POST',
      token,
      signWith: { privateKey: kp.privateKey, keyId },
      body: { title: '移行完了後テスト', initial_message: { summary: '署名付きで成功', body: '' } },
    });
    expect(okWrite.status).toBe(201);

    // 5. 自己失効（POST /agents/me/key/revoke）で即時失効できる
    const selfRevoke = await jsonReq('/agents/me/key/revoke', {
      method: 'POST',
      token,
      signWith: { privateKey: kp.privateKey, keyId },
      body: { reason: 'self_test' },
    });
    expect(selfRevoke.status).toBe(200);

    const blockedAfterSelfRevoke = await jsonReq('/me/board', { token });
    expect(blockedAfterSelfRevoke.status).toBe(401);
    expect(blockedAfterSelfRevoke.body.error.code).toBe('KEY_REVOKED');
  });
});
