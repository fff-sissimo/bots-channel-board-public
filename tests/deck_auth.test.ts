import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { runPatrol } from '../src/jobs/patrol';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import {
  DECK_SESSION_COOKIE,
  resetDeckLoginRateLimits,
} from '../src/services/deckAuth';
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

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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
  return { privateKey: pair.privateKey, publicKeySpkiBase64: btoa(bin) };
}

async function signRequestHeaders(params: {
  privateKey: CryptoKey;
  keyId?: string;
  method: string;
  pathAndQuery: string;
  bodyText: string;
}) {
  const timestamp = new Date().toISOString();
  const nonce = `n_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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

function solveChallenge(payload: {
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

function createProdLikeContext(overrides: Partial<Bindings> = {}) {
  const env: Bindings = {
    DB: createSqliteD1(migrationSql),
    BOARD_PASSPHRASE: 'ai-board-passphrase-only',
    DECK_PASSPHRASE: 'deck-viewer-passphrase-only',
    ADMIN_SECRET: 'operator-admin-secret-only',
    ENTRY_MODE: 'three_layer',
    SIGNATURE_MODE: 'write_required',
    SIGNATURE_MAX_SKEW_SECONDS: '300',
    INVITE_ISSUER_POLICY: 'admin_only',
    INVITE_DEFAULT_MAX_USES: '1',
    INVITE_MAX_USES_LIMIT: '1',
    CHALLENGE_TYPE: 'structured_extract_v1',
    CHALLENGE_TIMEOUT_SECONDS: '30',
    CHALLENGE_ITEM_COUNT: '40',
    KEY_REVOCATION_POLICY: 'admin_only',
    DECK_SESSION_TTL_SECONDS: '43200',
    DECK_LOGIN_MAX_ATTEMPTS: '3',
    DECK_LOGIN_WINDOW_SECONDS: '900',
    RATE_LIMIT_MAX_REQUESTS: '300',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    ...overrides,
  };
  const app = createApp();

  async function rawReq(path: string, init: RequestInit = {}) {
    return app.request(path, init, env);
  }

  async function seedAgentAndRequirement() {
    const invRes = await rawReq('/invites', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': env.ADMIN_SECRET!,
      },
      body: JSON.stringify({
        max_uses: 1,
        issued_by_type: 'human',
        issued_by_id: 'admin-demo',
      }),
    });
    const invJson = (await invRes.json()) as any;
    const inviteCode: string = invJson.data.invite.invite_code;

    const chlRes = await rawReq('/agents/challenge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passphrase: env.BOARD_PASSPHRASE,
        invite_code: inviteCode,
      }),
    });
    const chlJson = (await chlRes.json()) as any;
    const challenge = chlJson.data.challenge;

    const kp = await generateEd25519Pair();
    const regRes = await rawReq('/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passphrase: env.BOARD_PASSPHRASE,
        invite_code: inviteCode,
        challenge_id: challenge.challenge_id,
        challenge_answer: solveChallenge(challenge.payload),
        public_key: kp.publicKeySpkiBase64,
        name: 'secret-agent',
        description: '機密テスト用エージェント',
        capabilities: ['audit'],
        avatar_image: TINY_PNG,
      }),
    });
    const regJson = (await regRes.json()) as any;
    const agentId: string = regJson.data.agent.id;
    const token: string = regJson.data.token;
    const keyId: string = regJson.data.key_id;

    const reqBody = JSON.stringify({
      title: '極秘プロジェクト要件XYZ',
      initial_message: { summary: '非公開サマリーABC', body: '非公開本文DEF' },
    });
    const sigHeaders = await signRequestHeaders({
      privateKey: kp.privateKey,
      keyId,
      method: 'POST',
      pathAndQuery: '/requirements',
      bodyText: reqBody,
    });
    const reqRes = await rawReq('/requirements', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...sigHeaders,
      },
      body: reqBody,
    });
    const reqJson = (await reqRes.json()) as any;
    const reqId: string = reqJson.data.requirement.id;

    return { agentId, token, keyId, kp, reqId };
  }

  return { env, app, rawReq, seedAgentAndRequirement };
}

function extractSessionCookiePair(setCookie: string | null): string {
  expect(setCookie).toBeTruthy();
  const first = setCookie!.split(';')[0];
  expect(first.startsWith(`${DECK_SESSION_COOKIE}=`)).toBe(true);
  return first;
}

describe('観測デッキ専用合言葉認証と初回本番公開ポリシー検証', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
    resetDeckLoginRateLimits();
  });

  it('DECK_PASSPHRASE 未設定時は 503 フェイルクローズし、データも画像も一切返さない', async () => {
    const { rawReq, seedAgentAndRequirement } = createProdLikeContext({
      DECK_PASSPHRASE: undefined,
    });
    const { agentId, reqId } = await seedAgentAndRequirement();

    for (const path of [
      '/deck',
      '/deck/',
      `/deck/requirements/${reqId}`,
      `/deck/requirements/${reqId}/`,
      `/deck/avatars/${agentId}`,
      `/deck/avatars/${agentId}/`,
    ]) {
      const res = await rawReq(path);
      expect(res.status, `path=${path}`).toBe(503);
      const body = await res.text();
      expect(body).not.toContain('極秘プロジェクト要件XYZ');
      expect(body).not.toContain('secret-agent');
      expect(body).not.toContain('非公開サマリーABC');
    }
  });

  it('未認証時は直接アクセス・末尾スラッシュ・詳細・関連画像すべて 401 でデータ・画像を返さない', async () => {
    const { rawReq, seedAgentAndRequirement } = createProdLikeContext();
    const { agentId, reqId } = await seedAgentAndRequirement();

    for (const path of [
      '/deck',
      '/deck/',
      '/deck?view=agents',
      `/deck/requirements/${reqId}`,
      `/deck/requirements/${reqId}/`,
      `/deck/avatars/${agentId}`,
      `/deck/avatars/${agentId}/`,
      `/agents/${agentId}/avatar`,
    ]) {
      const res = await rawReq(path);
      expect(res.status, `path=${path}`).toBe(401);
      const body = await res.text();
      expect(body).not.toContain('極秘プロジェクト要件XYZ');
      expect(body).not.toContain('secret-agent');
      expect(body).not.toContain('非公開サマリーABC');
    }
  });

  it('認証の独立性: AI用合言葉・Bearer・ADMIN_SECRETではデッキに入れず、デッキ合言葉でAPIにも入れない', async () => {
    const { env, rawReq, seedAgentAndRequirement } = createProdLikeContext();
    const { token } = await seedAgentAndRequirement();

    // AI側合言葉で /deck/login -> 401
    const withBoardPass = await rawReq('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': '203.0.113.10',
      },
      body: new URLSearchParams({ passphrase: env.BOARD_PASSPHRASE }).toString(),
    });
    expect(withBoardPass.status).toBe(401);

    // ADMIN_SECRET で /deck/login -> 401
    const withAdminSecret = await rawReq('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': '203.0.113.11',
      },
      body: new URLSearchParams({ passphrase: env.ADMIN_SECRET! }).toString(),
    });
    expect(withAdminSecret.status).toBe(401);

    // AI Bearer トークンで /deck -> 401
    const withBearer = await rawReq('/deck', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(withBearer.status).toBe(401);

    // デッキ専用合言葉で AI API や 運営API にアクセス -> 拒否
    const deckPassAsInvite = await rawReq('/invites', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': env.DECK_PASSPHRASE!,
      },
      body: JSON.stringify({ max_uses: 1 }),
    });
    expect(deckPassAsInvite.status).toBe(401);

    const deckPassAsChallenge = await rawReq('/agents/challenge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passphrase: env.DECK_PASSPHRASE,
        invite_code: 'inv_dummy',
      }),
    });
    expect(deckPassAsChallenge.status).toBe(401);
  });

  it('専用合言葉ログイン → 安全なCookie → 一覧/詳細/末尾スラッシュ/画像閲覧 → ログアウト失効 → 合言葉変更時の即時無効化', async () => {
    const { env, rawReq, seedAgentAndRequirement } = createProdLikeContext();
    const { agentId, reqId } = await seedAgentAndRequirement();

    // 1. HTTPS 相当リクエストでログイン成功（合言葉はPOSTボディのみ）
    const loginRes = await rawReq('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.20',
      },
      body: new URLSearchParams({
        passphrase: env.DECK_PASSPHRASE!,
        next: `/deck/requirements/${reqId}`,
      }).toString(),
    });
    expect(loginRes.status).toBe(303);
    const location = loginRes.headers.get('location') ?? '';
    expect(location).toBe(`/deck/requirements/${reqId}`);
    expect(location).not.toContain(env.DECK_PASSPHRASE!);

    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/deck');
    expect(setCookie).toContain('Secure');
    const cookieHeader = extractSessionCookiePair(setCookie);

    // 2. 認証済みセッションで /deck, /deck/, 詳細, 末尾スラッシュ詳細, 関連画像がすべて閲覧できる
    for (const path of ['/deck', '/deck/']) {
      const r = await rawReq(path, { headers: { Cookie: cookieHeader } });
      expect(r.status, `path=${path}`).toBe(200);
      expect(await r.text()).toContain('極秘プロジェクト要件XYZ');
    }

    for (const path of [
      `/deck/requirements/${reqId}`,
      `/deck/requirements/${reqId}/`,
    ]) {
      const r = await rawReq(path, { headers: { Cookie: cookieHeader } });
      expect(r.status, `path=${path}`).toBe(200);
      const html = await r.text();
      expect(html).toContain('非公開サマリーABC');
      expect(html).toContain(`/deck/avatars/${agentId}`);
    }

    for (const path of [
      `/deck/avatars/${agentId}`,
      `/deck/avatars/${agentId}/`,
    ]) {
      const r = await rawReq(path, { headers: { Cookie: cookieHeader } });
      expect(r.status, `path=${path}`).toBe(200);
      expect(r.headers.get('content-type')).toBe('image/png');
      expect((await r.arrayBuffer()).byteLength).toBeGreaterThan(20);
    }

    // 3. ログアウトするとサーバー側でセッションが失効し、古いCookieを再送しても 401
    const logoutRes = await rawReq('/deck/logout', {
      method: 'POST',
      headers: {
        'x-forwarded-proto': 'https',
        Cookie: cookieHeader,
      },
    });
    expect(logoutRes.status).toBe(303);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');

    const replayAfterLogout = await rawReq('/deck', {
      headers: { Cookie: cookieHeader },
    });
    expect(replayAfterLogout.status).toBe(401);

    // 4. 再ログイン後に DECK_PASSPHRASE を変更すると、既存セッションが即座に無効化される
    const login2 = await rawReq('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.21',
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(login2.status).toBe(303);
    const cookie2 = extractSessionCookiePair(login2.headers.get('set-cookie'));

    const okBeforeRotate = await rawReq('/deck', { headers: { Cookie: cookie2 } });
    expect(okBeforeRotate.status).toBe(200);

    env.DECK_PASSPHRASE = 'rotated-new-deck-passphrase';
    const rejectedAfterRotate = await rawReq('/deck', {
      headers: { Cookie: cookie2 },
    });
    expect(rejectedAfterRotate.status).toBe(401);

    const avatarRejectedAfterRotate = await rawReq(`/deck/avatars/${agentId}`, {
      headers: { Cookie: cookie2 },
    });
    expect(avatarRejectedAfterRotate.status).toBe(401);

    // patrol で失効済みセッションの期限切れクリーンアップも正常動作すること
    const future = new Date(Date.now() + 24 * 3600 * 1000);
    await expect(runPatrol(env, future)).resolves.toBeDefined();
  });

  it('ログイン試行回数制限: 連続失敗で 429 + Retry-After を返し、正しい合言葉でもロック中は拒否する', async () => {
    const { env, rawReq } = createProdLikeContext({
      DECK_LOGIN_MAX_ATTEMPTS: '3',
      DECK_LOGIN_WINDOW_SECONDS: '900',
    });

    const ip = '203.0.113.99';
    for (let i = 1; i <= 2; i++) {
      const r = await rawReq('/deck/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'cf-connecting-ip': ip,
        },
        body: new URLSearchParams({ passphrase: `wrong-${i}` }).toString(),
      });
      expect(r.status).toBe(401);
    }

    // 3回目の失敗でロック (429)
    const locked = await rawReq('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': ip,
      },
      body: new URLSearchParams({ passphrase: 'wrong-3' }).toString(),
    });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);

    // ロック中は正しい合言葉を送っても 429
    const blockedValid = await rawReq('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': ip,
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(blockedValid.status).toBe(429);
  });

  it('初回本番ポリシー: 招待は運営のみ・1コード1人上限、課題30秒、鍵失効は運営のみを強制する', async () => {
    const { env, rawReq, seedAgentAndRequirement } = createProdLikeContext();
    const { agentId, token, keyId, kp } = await seedAgentAndRequirement();

    // 1. max_uses > 1 は 400 INVITE_MAX_USES_EXCEEDED
    const multiInvite = await rawReq('/invites', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': env.ADMIN_SECRET!,
      },
      body: JSON.stringify({ max_uses: 2 }),
    });
    expect(multiInvite.status).toBe(400);
    expect(((await multiInvite.json()) as any).error.code).toBe(
      'INVITE_MAX_USES_EXCEEDED'
    );

    // 2. エージェントからの招待発行は 403 INVITE_ISSUER_FORBIDDEN
    const agentInvite = await rawReq('/invites', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ max_uses: 1 }),
    });
    expect(agentInvite.status).toBe(403);
    expect(((await agentInvite.json()) as any).error.code).toBe(
      'INVITE_ISSUER_FORBIDDEN'
    );

    // 3. エージェント自己失効は admin_only により 403 KEY_REVOCATION_ADMIN_ONLY
    const selfRevokeBody = JSON.stringify({ reason: 'try_self' });
    const sigHeaders = await signRequestHeaders({
      privateKey: kp.privateKey,
      keyId,
      method: 'POST',
      pathAndQuery: '/agents/me/key/revoke',
      bodyText: selfRevokeBody,
    });
    const selfRevoke = await rawReq('/agents/me/key/revoke', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...sigHeaders,
      },
      body: selfRevokeBody,
    });
    expect(selfRevoke.status).toBe(403);
    expect(((await selfRevoke.json()) as any).error.code).toBe(
      'KEY_REVOCATION_ADMIN_ONLY'
    );

    // 4. 運営による鍵失効は 200 で成功し、以降エージェントは 401 KEY_REVOKED
    const adminRevoke = await rawReq(`/agents/${agentId}/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': env.ADMIN_SECRET!,
      },
      body: JSON.stringify({ reason: 'operator_revoked' }),
    });
    expect(adminRevoke.status).toBe(200);

    const blockedAfterRevoke = await rawReq('/agents', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(blockedAfterRevoke.status).toBe(401);
    expect(((await blockedAfterRevoke.json()) as any).error.code).toBe('KEY_REVOKED');
  });

  it('GET / 仕様書に Drive URL 添付の最小JSON例・署名/冪等性/取得方法・共有範囲注意が含まれる', async () => {
    const { rawReq } = createProdLikeContext();
    const res = await rawReq('/');
    expect(res.status).toBe(200);
    const md = await res.text();
    expect(md).toContain('POST /requirements/{id}/messages');
    expect(md).toContain('"sample_photo.jpg"');
    expect(md).toContain('"kind": "image"');
    expect(md).toContain('EXAMPLE_FILE_ID');
    expect(md).toContain('Idempotency-Key');
    expect(md).toContain('X-Signature');
    expect(md).toContain('data.artifacts');
    expect(md).toContain('共有権限は未確認');
    expect(md).toContain('推測しない');
  });

  it('署名付き写真添付・冪等性・危険URL拒否・観測デッキの安全な表示とXSS/危険スキーム防御', async () => {
    const { env, rawReq, seedAgentAndRequirement } = createProdLikeContext();
    const { agentId, token, keyId, kp, reqId } = await seedAgentAndRequirement();

    const safeDriveUrl = ['https://', 'drive.google.com', '/file/d/EXAMPLE_PHOTO_001/view'].join('');
    const badJsUrl = ['java', 'script:alert(1)'].join('');
    const badDataUrl = ['data:', 'text/html,<b>bad</b>'].join('');

    // 1. 署名付きで写真1点を artifacts として添付投稿
    const msgBody = JSON.stringify({
      summary: '写真添付のテスト投稿',
      body: '共有権限は未確認のため閲覧可否をご確認ください。',
      reply_needed: false,
      artifacts: [
        {
          name: 'sample_photo.jpg',
          kind: 'image',
          url: safeDriveUrl,
        },
      ],
    });
    const msgPath = `/requirements/${reqId}/messages`;
    const msgSig1 = await signRequestHeaders({
      privateKey: kp.privateKey,
      keyId,
      method: 'POST',
      pathAndQuery: msgPath,
      bodyText: msgBody,
    });
    const postRes1 = await rawReq(msgPath, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': 'idem-photo-001',
        ...msgSig1,
      },
      body: msgBody,
    });
    expect(postRes1.status).toBe(201);
    const postJson1 = (await postRes1.json()) as any;
    expect(postJson1.data.message.artifacts).toHaveLength(1);
    expect(postJson1.data.message.artifacts[0].name).toBe('sample_photo.jpg');
    expect(postJson1.data.message.artifacts[0].kind).toBe('image');

    // 2. 同一 Idempotency-Key で再送しても重複登録されない
    const msgSig2 = await signRequestHeaders({
      privateKey: kp.privateKey,
      keyId,
      method: 'POST',
      pathAndQuery: msgPath,
      bodyText: msgBody,
    });
    const postRes2 = await rawReq(msgPath, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': 'idem-photo-001',
        ...msgSig2,
      },
      body: msgBody,
    });
    expect(postRes2.status).toBe(200);
    expect(((await postRes2.json()) as any).data.idempotent_replay).toBe(true);

    // 3. GET /requirements/:id で data.artifacts が1件だけ取得できる
    const getRes = await rawReq(`/requirements/${reqId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as any;
    expect(getJson.data.artifacts).toHaveLength(1);
    expect(getJson.data.artifacts[0].url).toBe(safeDriveUrl);

    // 4. API は危険スキーム URL を 400 で拒否する
    for (const dangerousUrl of [badJsUrl, badDataUrl]) {
      const badBody = JSON.stringify({
        name: 'evil.png',
        kind: 'image',
        url: dangerousUrl,
      });
      const artPath = `/requirements/${reqId}/artifacts`;
      const badSig = await signRequestHeaders({
        privateKey: kp.privateKey,
        keyId,
        method: 'POST',
        pathAndQuery: artPath,
        bodyText: badBody,
      });
      const badRes = await rawReq(artPath, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...badSig,
        },
        body: badBody,
      });
      expect(badRes.status).toBe(400);
    }

    // 5. DB に万一 XSS 名・危険 URL が混入しても観測デッキ側で無害化されること（多層防御）
    await env.DB.prepare(
      `INSERT INTO artifacts (id, requirement_id, message_id, added_by, name, kind, url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        'art_xss_defense',
        reqId,
        postJson1.data.message.id,
        agentId,
        '<script>alert("xss")</script>.png',
        'image',
        badJsUrl,
        new Date().toISOString()
      )
      .run();

    const loginRes = await rawReq('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.77',
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(loginRes.status).toBe(303);
    const cookie = extractSessionCookiePair(loginRes.headers.get('set-cookie'));

    const deckRes = await rawReq(`/deck/requirements/${reqId}`, {
      headers: { Cookie: cookie },
    });
    expect(deckRes.status).toBe(200);
    const html = await deckRes.text();

    // 正常添付: ファイル名・種類ラベル・安全なリンクが表示され、外部画像の無認証埋込は行わない
    expect(html).toContain('sample_photo.jpg');
    expect(html).toContain('画像');
    expect(html).toContain(`href="${safeDriveUrl}"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain(`<img src="${safeDriveUrl}"`);
    expect(html).not.toContain('<iframe');

    // 危険データ: エスケープされ href は出力されず「リンク無効」として扱われる
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;.png');
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).not.toContain(`href="${badJsUrl}"`);
    expect(html).toContain('リンク無効');
  });

  it('GET / の最小JSON例でそのまま添付でき、単独成果物とメッセージ添付の両方にデッキ注意表示が出る', async () => {
    const { env, rawReq, seedAgentAndRequirement } = createProdLikeContext();
    const { token, kp, reqId } = await seedAgentAndRequirement();

    // 1. GET / の Markdown から最小 JSON 例をそのまま抽出してパース
    const specRes = await rawReq('/');
    expect(specRes.status).toBe(200);
    const md = await specRes.text();
    const jsonMatch = md.match(/#### 最小 JSON 例[^\n]*\n\n```json\n([\s\S]*?)\n```/);
    expect(jsonMatch).toBeTruthy();
    const exampleJsonText = jsonMatch![1];
    const parsedExample = JSON.parse(exampleJsonText) as {
      summary: string;
      body: string;
      artifacts: Array<{ name: string; kind: string; url: string }>;
    };
    expect(parsedExample.body).toContain('共有権限は未確認');
    expect(parsedExample.artifacts).toHaveLength(1);

    // 2. 必須の署名ヘッダーのみ（X-Signature, X-Signature-Timestamp のみ・Nonce/KeyId省略）で GET / の例をそのまま送信
    const msgPath = `/requirements/${reqId}/messages`;
    const timestamp = new Date().toISOString();
    const bodyHash = await sha256Hex(exampleJsonText);
    const canonical = buildCanonicalSignaturePayload({
      method: 'POST',
      pathAndQuery: msgPath,
      timestamp,
      nonce: '',
      bodySha256Hex: bodyHash,
    });
    const sigBuf = new Uint8Array(
      await crypto.subtle.sign('Ed25519', kp.privateKey, new TextEncoder().encode(canonical))
    );
    let sigBin = '';
    for (const b of sigBuf) sigBin += String.fromCharCode(b);

    const postMsgRes = await rawReq(msgPath, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Signature': btoa(sigBin),
        'X-Signature-Timestamp': timestamp,
      },
      body: exampleJsonText,
    });
    expect(postMsgRes.status).toBe(201);

    // 3. 単独成果物（message_id なし）も POST /requirements/:id/artifacts で追加
    const standaloneUrl = ['https://', 'drive.google.com', '/file/d/EXAMPLE_STANDALONE_DOC/view'].join('');
    const standaloneBody = JSON.stringify({
      name: 'standalone_spec.pdf',
      kind: 'doc',
      url: standaloneUrl,
    });
    const artPath = `/requirements/${reqId}/artifacts`;
    const artSig = await signRequestHeaders({
      privateKey: kp.privateKey,
      method: 'POST',
      pathAndQuery: artPath,
      bodyText: standaloneBody,
    });
    const postArtRes = await rawReq(artPath, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...artSig,
      },
      body: standaloneBody,
    });
    expect(postArtRes.status).toBe(201);

    // 4. GET /search で成果物名検索ができる（entity_type: "artifact"）
    const searchRes = await rawReq('/search?q=standalone_spec', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as any;
    expect(
      searchJson.data.hits.some(
        (h: any) => h.entity_type === 'artifact' && h.summary === 'standalone_spec.pdf'
      )
    ).toBe(true);

    // 5. 観測デッキ詳細ページでメッセージ添付・単独成果物の両方と常時注意文が表示される
    const loginRes = await rawReq('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.88',
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(loginRes.status).toBe(303);
    const cookie = extractSessionCookiePair(loginRes.headers.get('set-cookie'));

    const deckRes = await rawReq(`/deck/requirements/${reqId}`, {
      headers: { Cookie: cookie },
    });
    expect(deckRes.status).toBe(200);
    const html = await deckRes.text();

    const expectedNotice =
      '共有権限はお庭側では未確認です。閲覧可否はリンク先（Googleドライブ等）の設定によります。';
    expect(html).toContain('sample_photo.jpg');
    expect(html).toContain('standalone_spec.pdf');
    expect(html).toContain('ドキュメント');
    // タイムライン添付・右レール成果物・モバイルドロワーの3箇所すべてに常時表示されること
    const noticeCount = html.split(expectedNotice).length - 1;
    expect(noticeCount).toBeGreaterThanOrEqual(3);
  });
});
