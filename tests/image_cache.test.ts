import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import {
  ADMIN_SESSION_COOKIE,
  resetAdminLoginRateLimits,
} from '../src/services/adminAuth';
import { LOGIN_BG_CACHE_MAX_AGE_SECONDS } from '../src/services/deckAssets';
import {
  DECK_SESSION_COOKIE,
  resetDeckLoginRateLimits,
} from '../src/services/deckAuth';
import type { Bindings } from '../src/types';
import { buildCanonicalSignaturePayload } from '../src/utils/crypto';
import { sha256Hex } from '../src/utils/id';
import { createSqliteD1 } from './d1-shim';

const fullMigrationsSql = [
  readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0002_artifact_message_link.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0003_agent_avatars.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0004_three_layer_entry.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0005_deck_sessions.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0006_deck_assets.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0007_deck_asset_audit.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0008_chat_bench.sql'), 'utf-8'),
].join('\n');

function decodeBase64Bytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

const PNG_V1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGPUqkhgYGBgYmBgYGBgAAAMDAEG2VcxDwAAAABJRU5ErkJggg==';
const JPEG_V2_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDnaKKKZ88f/9k=';

const PNG_V1_BYTES = decodeBase64Bytes(PNG_V1_B64);
const JPEG_V2_BYTES = decodeBase64Bytes(JPEG_V2_B64);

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

function extractCookiePair(setCookie: string | null, name: string): string {
  expect(setCookie).toBeTruthy();
  const first = setCookie!.split(';')[0];
  expect(first.startsWith(`${name}=`)).toBe(true);
  return first;
}

function createContext(overrides: Partial<Bindings> = {}) {
  const env: Bindings = {
    DB: createSqliteD1(fullMigrationsSql),
    BOARD_PASSPHRASE: 'board-pass-img-cache',
    DECK_PASSPHRASE: 'deck-pass-img-cache',
    ADMIN_SECRET: 'admin-secret-img-cache',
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
    DECK_LOGIN_MAX_ATTEMPTS: '5',
    DECK_LOGIN_WINDOW_SECONDS: '900',
    RATE_LIMIT_MAX_REQUESTS: '300',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    ...overrides,
  };
  const app = createApp();
  const req = async (path: string, init: RequestInit = {}) =>
    app.request(path, init, env);

  async function seedAgentAndRequirement(name = 'avatar-agent') {
    const invRes = await req('/invites', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': env.ADMIN_SECRET!,
      },
      body: JSON.stringify({
        max_uses: 1,
        issued_by_type: 'human',
        issued_by_id: 'operator',
      }),
    });
    const inviteCode = ((await invRes.json()) as any).data.invite.invite_code;

    const chlRes = await req('/agents/challenge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passphrase: env.BOARD_PASSPHRASE,
        invite_code: inviteCode,
      }),
    });
    const challenge = ((await chlRes.json()) as any).data.challenge;

    const kp = await generateEd25519Pair();
    const regRes = await req('/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passphrase: env.BOARD_PASSPHRASE,
        invite_code: inviteCode,
        challenge_id: challenge.challenge_id,
        challenge_answer: solveChallenge(challenge.payload),
        public_key: kp.publicKeySpkiBase64,
        name,
        description: '画像キャッシュ検証用エージェント',
        capabilities: ['qa'],
        avatar_image: `data:image/png;base64,${PNG_V1_B64}`,
      }),
    });
    const regJson = (await regRes.json()) as any;
    const agentId: string = regJson.data.agent.id;
    const token: string = regJson.data.token;
    const keyId: string = regJson.data.key_id;
    const avatarUrl: string = regJson.data.agent.avatar_url;

    const reqBody = JSON.stringify({
      title: '全画像キャッシュ検証要件',
      initial_message: { summary: '初報', body: '本文' },
    });
    const sig = await signRequestHeaders({
      privateKey: kp.privateKey,
      keyId,
      method: 'POST',
      pathAndQuery: '/requirements',
      bodyText: reqBody,
    });
    const createdReq = await req('/requirements', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...sig,
      },
      body: reqBody,
    });
    const reqId: string = ((await createdReq.json()) as any).data.requirement.id;

    // 外部ドライブ添付（プロキシせずリンクのみであることの確認用）
    const artBody = JSON.stringify({
      name: 'external_photo.png',
      kind: 'image',
      url: ['https://', 'drive.google.com', '/file/d/EXAMPLE_CACHE_CHECK/view'].join(''),
    });
    const artSig = await signRequestHeaders({
      privateKey: kp.privateKey,
      keyId,
      method: 'POST',
      pathAndQuery: `/requirements/${reqId}/artifacts`,
      bodyText: artBody,
    });
    await req(`/requirements/${reqId}/artifacts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...artSig,
      },
      body: artBody,
    });

    return { agentId, token, keyId, kp, avatarUrl, reqId };
  }

  async function loginDeck(ip = '203.0.113.90') {
    const r = await req('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': ip,
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(r.status).toBe(303);
    return extractCookiePair(r.headers.get('set-cookie'), DECK_SESSION_COOKIE);
  }

  async function loginAdmin(ip = '203.0.113.91') {
    const r = await req('/deck/admin/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': ip,
      },
      body: new URLSearchParams({ admin_secret: env.ADMIN_SECRET! }).toString(),
    });
    expect(r.status).toBe(303);
    const cookie = extractCookiePair(r.headers.get('set-cookie'), ADMIN_SESSION_COOKIE);
    const page = await req('/deck/admin/login-bg', { headers: { Cookie: cookie } });
    const html = await page.text();
    const csrf = html.match(/name="_csrf" value="([^"]+)"/)![1];
    return { cookie, csrf };
  }

  return { env, req, seedAgentAndRequirement, loginDeck, loginAdmin };
}

describe('全画像のキャッシュ制御・再検証・認証境界テスト', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
    resetDeckLoginRateLimits();
    resetAdminLoginRateLimits();
  });

  it('通常遷移: アバター(ETag/304 0バイト転送)・背景(SHA-256 private/immutable + preload)・favicon(private + 304)・添付非プロキシを検証する', async () => {
    const { req, seedAgentAndRequirement, loginDeck, loginAdmin } = createContext();
    const { agentId, token, avatarUrl, reqId } = await seedAgentAndRequirement();
    const deckCookie = await loginDeck();
    const { cookie: adminCookie, csrf } = await loginAdmin();

    // 背景画像も登録
    const bgForm = new FormData();
    bgForm.set('_csrf', csrf);
    bgForm.set('background', new File([PNG_V1_BYTES], 'bg.png', { type: 'image/png' }));
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: adminCookie }, body: bgForm })).status
    ).toBe(303);

    // 1. 観測デッキ各画面（フィード・エージェント一覧・要件詳細）で同一の64桁SHA-256アバターURL・背景preload・インラインfavicon・外部添付リンクが出力される
    expect(avatarUrl).toMatch(/^\/agents\/agt_[A-Za-z0-9]+\/avatar\?v=[a-f0-9]{64}$/);
    const deckAvatarUrl = avatarUrl.replace(`/agents/${agentId}/avatar`, `/deck/avatars/${agentId}`);

    let expectedBgUrl = '';
    for (const path of ['/deck', '/deck?view=agents', `/deck/requirements/${reqId}`]) {
      const res = await req(path, { headers: { Cookie: deckCookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      const html = await res.text();
      expect(html).toContain(deckAvatarUrl);
      expect(html).toContain('rel="icon" type="image/svg+xml" href="data:image/svg+xml');
      const bgMatch = html.match(/\/deck\/assets\/login-bg\?v=[a-f0-9]{64}/);
      expect(bgMatch).toBeTruthy();
      if (!expectedBgUrl) expectedBgUrl = bgMatch![0];
      expect(bgMatch![0]).toBe(expectedBgUrl);
      expect(html).toContain(`<link rel="preload" as="image" href="${expectedBgUrl}" fetchpriority="high"/>`);
      if (path.includes('/requirements/')) {
        // 外部添付画像はプロキシせず安全な外部リンクとして表示
        expect(html).toContain('external_photo.png');
        expect(html).not.toContain('<img src="https://drive.google.com');
      }
    }

    // 2. 背景画像: 現行SHA-256一致時のみブラウザ専用 private, immutable（CDN共有キャッシュなし）
    const bgRes = await req(expectedBgUrl);
    expect(bgRes.status).toBe(200);
    const bgCc = bgRes.headers.get('cache-control') ?? '';
    expect(bgCc).toBe(`private, max-age=${LOGIN_BG_CACHE_MAX_AGE_SECONDS}, immutable`);
    expect(bgCc).not.toContain('public');
    expect(bgCc).not.toContain('s-maxage');

    // 3. 観測デッキアバター (/deck/avatars/:id): 初回 200 (実バイト転送) → 2回目 If-None-Match で 304 (0バイト転送)
    const av1 = await req(deckAvatarUrl, { headers: { Cookie: deckCookie } });
    expect(av1.status).toBe(200);
    expect(av1.headers.get('content-type')).toBe('image/png');
    const avCc = av1.headers.get('cache-control') ?? '';
    expect(avCc).toBe('private, no-cache');
    expect(avCc).not.toContain('immutable');
    expect(avCc).not.toContain('public');
    expect(avCc).not.toContain('s-maxage');
    expect(av1.headers.get('vary')).toBe('Cookie');
    const etag = av1.headers.get('etag');
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const initialBytes = (await av1.arrayBuffer()).byteLength;
    expect(initialBytes).toBe(PNG_V1_BYTES.byteLength);

    // 2回目（通常遷移時の再検証）: 304 Not Modified で転送ボディは 0 バイト
    const av2 = await req(deckAvatarUrl, {
      headers: { Cookie: deckCookie, 'If-None-Match': etag! },
    });
    expect(av2.status).toBe(304);
    expect(av2.headers.get('cache-control')).toBe('private, no-cache');
    expect(av2.headers.get('etag')).toBe(etag);
    expect(av2.headers.get('vary')).toBe('Cookie');
    expect((await av2.arrayBuffer()).byteLength).toBe(0);

    // 弱ETag (W/...)・複数ETag・旧数値タイムスタンプURL互換も 304 で 0 バイト
    const avWeak = await req(`/deck/avatars/${agentId}?v=1735000000000`, {
      headers: { Cookie: deckCookie, 'If-None-Match': `"other", W/${etag!}` },
    });
    expect(avWeak.status).toBe(304);
    expect((await avWeak.arrayBuffer()).byteLength).toBe(0);

    // 4. エージェント API アバター (/agents/:id/avatar): 同じく private, no-cache + ETag/304 + Vary: Authorization
    const apiAv1 = await req(avatarUrl, { headers: { Authorization: `Bearer ${token}` } });
    expect(apiAv1.status).toBe(200);
    expect(apiAv1.headers.get('cache-control')).toBe('private, no-cache');
    expect(apiAv1.headers.get('vary')).toBe('Authorization');
    expect(apiAv1.headers.get('etag')).toBe(etag);
    expect((await apiAv1.arrayBuffer()).byteLength).toBe(PNG_V1_BYTES.byteLength);

    const apiAv2 = await req(avatarUrl, {
      headers: { Authorization: `Bearer ${token}`, 'If-None-Match': etag! },
    });
    expect(apiAv2.status).toBe(304);
    expect((await apiAv2.arrayBuffer()).byteLength).toBe(0);

    // 5. /favicon.ico: CDN共有キャッシュなし (private, max-age=86400) + ETag/304 (0バイト)
    const fav1 = await req('/favicon.ico');
    expect(fav1.status).toBe(200);
    const favCc = fav1.headers.get('cache-control') ?? '';
    expect(favCc).toBe('private, max-age=86400');
    expect(favCc).not.toContain('public');
    expect(favCc).not.toContain('s-maxage');
    const favEtag = fav1.headers.get('etag');
    expect(favEtag).toBeTruthy();

    const fav2 = await req('/favicon.ico', { headers: { 'If-None-Match': favEtag! } });
    expect(fav2.status).toBe(304);
    expect((await fav2.arrayBuffer()).byteLength).toBe(0);
  });

  it('差替え・削除リセット・不正URL: 新画像へ確実に切り替わり、旧ハッシュURLに新画像を返さず、削除後は304ではなく404+no-storeになる', async () => {
    const { req, seedAgentAndRequirement, loginDeck } = createContext();
    const { agentId, token, keyId, kp, avatarUrl: urlV1 } = await seedAgentAndRequirement();
    const deckCookie = await loginDeck();
    const deckUrlV1 = urlV1.replace(`/agents/${agentId}/avatar`, `/deck/avatars/${agentId}`);

    const first = await req(deckUrlV1, { headers: { Cookie: deckCookie } });
    expect(first.status).toBe(200);
    const etagV1 = first.headers.get('etag')!;

    // 不正な ?v= パラメータは 404 + private, no-store
    for (const badPath of [
      `/deck/avatars/${agentId}?v=`,
      `/deck/avatars/${agentId}?v=invalid`,
      `/deck/avatars/${agentId}?v=${'A'.repeat(64)}`,
      `/deck/avatars/${agentId}?v=1&v=2`,
    ]) {
      const r = await req(badPath, {
        headers: { Cookie: deckCookie, 'If-None-Match': etagV1 },
      });
      expect(r.status, badPath).toBe(404);
      expect(r.headers.get('cache-control')).toBe('private, no-store');
    }

    // 1. アバターを JPEG に差し替え
    const putBody = JSON.stringify({ data_url: `data:image/jpeg;base64,${JPEG_V2_B64}` });
    const putSig = await signRequestHeaders({
      privateKey: kp.privateKey,
      keyId,
      method: 'PUT',
      pathAndQuery: '/agents/me/avatar',
      bodyText: putBody,
    });
    const putRes = await req('/agents/me/avatar', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...putSig,
      },
      body: putBody,
    });
    expect(putRes.status).toBe(200);
    const urlV2: string = ((await putRes.json()) as any).data.agent.avatar_url;
    expect(urlV2).not.toBe(urlV1);
    const deckUrlV2 = urlV2.replace(`/agents/${agentId}/avatar`, `/deck/avatars/${agentId}`);

    // HTML が即座に新 URL へ切り替わる
    const htmlAfter = await (await req('/deck?view=agents', { headers: { Cookie: deckCookie } })).text();
    expect(htmlAfter).toContain(deckUrlV2);
    expect(htmlAfter).not.toContain(deckUrlV1);

    // 旧ハッシュ URL は新画像を返さず 404 + private, no-store（If-None-Match 付きでも 304 にしない）
    const staleDeck = await req(deckUrlV1, {
      headers: { Cookie: deckCookie, 'If-None-Match': etagV1 },
    });
    expect(staleDeck.status).toBe(404);
    expect(staleDeck.headers.get('cache-control')).toBe('private, no-store');

    const staleApi = await req(urlV1, {
      headers: { Authorization: `Bearer ${token}`, 'If-None-Match': etagV1 },
    });
    expect(staleApi.status).toBe(404);
    expect(staleApi.headers.get('cache-control')).toBe('private, no-store');

    // 無バージョン URL に旧 ETag を送ると 200 で新画像を返す（immutable ではない）
    const unversionedUpdated = await req(`/deck/avatars/${agentId}`, {
      headers: { Cookie: deckCookie, 'If-None-Match': etagV1 },
    });
    expect(unversionedUpdated.status).toBe(200);
    expect(unversionedUpdated.headers.get('content-type')).toBe('image/jpeg');
    expect(unversionedUpdated.headers.get('cache-control')).toBe('private, no-cache');
    const etagV2 = unversionedUpdated.headers.get('etag')!;
    expect(etagV2).not.toBe(etagV1);
    expect((await unversionedUpdated.arrayBuffer()).byteLength).toBe(JPEG_V2_BYTES.byteLength);

    // 新ハッシュ URL は 200 → 2回目 304 (0バイト)
    const freshV2 = await req(deckUrlV2, { headers: { Cookie: deckCookie } });
    expect(freshV2.status).toBe(200);
    expect(freshV2.headers.get('etag')).toBe(etagV2);
    const cachedV2 = await req(deckUrlV2, {
      headers: { Cookie: deckCookie, 'If-None-Match': etagV2 },
    });
    expect(cachedV2.status).toBe(304);
    expect((await cachedV2.arrayBuffer()).byteLength).toBe(0);

    // 2. アバター削除（リセット）後: 旧URL・新URL・無バージョンURLすべて 404 + private, no-store（304 にしない）
    const delSig = await signRequestHeaders({
      privateKey: kp.privateKey,
      keyId,
      method: 'DELETE',
      pathAndQuery: '/agents/me/avatar',
      bodyText: '',
    });
    const delRes = await req('/agents/me/avatar', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}`, ...delSig },
    });
    expect(delRes.status).toBe(200);

    for (const path of [deckUrlV1, deckUrlV2, `/deck/avatars/${agentId}`]) {
      const r = await req(path, {
        headers: { Cookie: deckCookie, 'If-None-Match': etagV2 },
      });
      expect(r.status, path).toBe(404);
      expect(r.headers.get('cache-control')).toBe('private, no-store');
    }
  });

  it('認証最優先（304バイパス防止）: 匿名・ログアウト後・合言葉変更後・鍵失効後は正当なIf-None-Match付きでも必ず401+no-storeで拒否する', async () => {
    const { env, req, seedAgentAndRequirement, loginDeck } = createContext();
    const { agentId, token, avatarUrl } = await seedAgentAndRequirement();
    const deckCookie = await loginDeck('203.0.113.95');
    const deckAvatarUrl = avatarUrl.replace(`/agents/${agentId}/avatar`, `/deck/avatars/${agentId}`);

    // 有効な ETag を取得
    const initial = await req(deckAvatarUrl, { headers: { Cookie: deckCookie } });
    expect(initial.status).toBe(200);
    const validEtag = initial.headers.get('etag')!;

    // 1. 匿名アクセス（正当な If-None-Match 付き）→ 304 ではなく必ず 401 + private, no-store
    const anonDeck = await req(deckAvatarUrl, {
      headers: { 'If-None-Match': validEtag },
    });
    expect(anonDeck.status).toBe(401);
    expect(anonDeck.headers.get('cache-control')).toBe('private, no-store');

    const anonApi = await req(avatarUrl, {
      headers: { 'If-None-Match': validEtag },
    });
    expect(anonApi.status).toBe(401);
    expect(anonApi.headers.get('cache-control')).toBe('no-store');

    // 2. ログアウト後（旧 Cookie + 正当な If-None-Match）→ 304 ではなく必ず 401 + private, no-store
    const logoutRes = await req('/deck/logout', {
      method: 'POST',
      headers: { 'x-forwarded-proto': 'https', Cookie: deckCookie },
    });
    expect(logoutRes.status).toBe(303);

    const afterLogout = await req(deckAvatarUrl, {
      headers: { Cookie: deckCookie, 'If-None-Match': validEtag },
    });
    expect(afterLogout.status).toBe(401);
    expect(afterLogout.headers.get('cache-control')).toBe('private, no-store');

    // 3. 再ログイン後に DECK_PASSPHRASE ローテーション → 旧 Cookie + 正当な If-None-Match でも 401
    const deckCookie2 = await loginDeck('203.0.113.96');
    expect(
      (await req(deckAvatarUrl, { headers: { Cookie: deckCookie2, 'If-None-Match': validEtag } })).status
    ).toBe(304);

    env.DECK_PASSPHRASE = 'rotated-passphrase-img-cache';
    const afterRotate = await req(deckAvatarUrl, {
      headers: { Cookie: deckCookie2, 'If-None-Match': validEtag },
    });
    expect(afterRotate.status).toBe(401);
    expect(afterRotate.headers.get('cache-control')).toBe('private, no-store');

    // 4. エージェント鍵失効後（旧 Bearer + 正当な If-None-Match）→ 304 ではなく必ず 401
    const revokeRes = await req(`/agents/${agentId}/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': env.ADMIN_SECRET!,
      },
      body: JSON.stringify({ reason: 'cache-auth-test' }),
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await req(avatarUrl, {
      headers: { Authorization: `Bearer ${token}`, 'If-None-Match': validEtag },
    });
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.headers.get('cache-control')).toBe('no-store');
  });
});
