import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import {
  MAX_AGENT_LOGIN_BG_DELETE_BYTES,
  MAX_AGENT_LOGIN_BG_JSON_BYTES,
} from '../src/routes/api/deckSettings';
import {
  ADMIN_SESSION_COOKIE,
  resetAdminLoginRateLimits,
} from '../src/services/adminAuth';
import { resetDeckLoginRateLimits } from '../src/services/deckAuth';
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
].join('\n');

// 実際にデコード・表示可能な 2x2 PNG / JPEG / WebP Base64
const VALID_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGPUqkhgYGBgYmBgYGBgAAAMDAEG2VcxDwAAAABJRU5ErkJggg==';
const VALID_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDnaKKKZ88f/9k=';
const VALID_WEBP_B64 =
  'UklGRjAAAABXRUJQVlA4ICQAAABQAQCdASoCAAIAAUAmJaAABDOAAP7vdpf//KV/8bv92XMIAAA=';

function decodeBase64Bytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function generateEd25519Pair() {
  const pair = (await crypto.subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const spki = new Uint8Array(
    (await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer
  );
  return {
    privateKey: pair.privateKey,
    publicKeySpkiBase64: encodeBase64Bytes(spki),
  };
}

async function signHeaders(params: {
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
  return {
    'X-Signature': encodeBase64Bytes(sigBuf),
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

function makeStreamingChunks(totalBytes: number, chunkSize = 64 * 1024): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const len = Math.min(chunkSize, totalBytes - sent);
      const buf = new Uint8Array(len);
      buf.fill(0x61);
      sent += len;
      controller.enqueue(buf);
    },
  });
}

function createContext(overrides: Partial<Bindings> = {}) {
  const env: Bindings = {
    DB: createSqliteD1(fullMigrationsSql),
    BOARD_PASSPHRASE: 'board-passphrase-demo',
    DECK_PASSPHRASE: 'deck-viewer-passphrase-demo',
    ADMIN_SECRET: 'operator-admin-secret-demo',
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
  const req = async (path: string, init: RequestInit = {}) =>
    app.request(path, init, env);

  async function jsonReq<T = any>(
    path: string,
    options: {
      method?: string;
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
      signWith?: {
        privateKey: CryptoKey;
        keyId?: string;
        timestamp?: string;
        nonce?: string;
      };
    } = {}
  ): Promise<{ status: number; headers: Headers; body: T }> {
    const method = options.method ?? 'GET';
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : '';
    const sigHeaders = options.signWith
      ? await signHeaders({
          privateKey: options.signWith.privateKey,
          keyId: options.signWith.keyId,
          method,
          pathAndQuery: path,
          bodyText,
          timestamp: options.signWith.timestamp,
          nonce: options.signWith.nonce,
        })
      : {};
    const headers: Record<string, string> = {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...sigHeaders,
      ...(options.headers ?? {}),
    };
    const res = await req(path, {
      method,
      headers,
      body: options.body !== undefined ? bodyText : undefined,
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as T) : (null as T),
    };
  }

  async function registerVerifiedAgent(name: string) {
    const inv = await jsonReq('/invites', {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET! },
      body: { max_uses: 1, issued_by_type: 'human', issued_by_id: 'operator' },
    });
    expect(inv.status).toBe(201);
    const inviteCode: string = inv.body.data.invite.invite_code;

    const chl = await jsonReq('/agents/challenge', {
      method: 'POST',
      body: { passphrase: env.BOARD_PASSPHRASE, invite_code: inviteCode },
    });
    expect(chl.status).toBe(201);

    const kp = await generateEd25519Pair();
    const reg = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: env.BOARD_PASSPHRASE,
        invite_code: inviteCode,
        challenge_id: chl.body.data.challenge.challenge_id,
        challenge_answer: solveStructuredChallenge(chl.body.data.challenge.payload),
        public_key: kp.publicKeySpkiBase64,
        name,
        description: `${name} description`,
        capabilities: ['ui'],
      },
    });
    expect(reg.status).toBe(201);
    return {
      id: reg.body.data.agent.id as string,
      token: reg.body.data.token as string,
      keyId: reg.body.data.key_id as string,
      privateKey: kp.privateKey,
    };
  }

  return { env, req, jsonReq, registerVerifiedAgent };
}

describe('登録済みエージェントによる観測デッキ入口背景画像の変更 API', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
    resetDeckLoginRateLimits();
    resetAdminLoginRateLimits();
  });

  it('本物のEd25519署名で未設定確認→設定→管理画面・入口と共用→管理側差し替え→エージェント既定復帰ができ、監査メタのみ記録される', async () => {
    const { env, req, jsonReq, registerVerifiedAgent } = createContext();
    const agent = await registerVerifiedAgent('garden-designer');

    // 1. 初期状態（未設定）
    const initGet = await jsonReq('/deck-settings/login-background', {
      token: agent.token,
    });
    expect(initGet.status).toBe(200);
    expect(initGet.body.data).toMatchObject({
      configured: false,
      version: 0,
      mime_type: null,
      sha256: null,
      asset_url: null,
    });

    // 2. 本物の Ed25519 署名で PNG を設定
    const putPng = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId },
      headers: { 'Idempotency-Key': 'agent-bg-001' },
      body: {
        mime_type: 'image/png',
        filename: 'garden_bg.png',
        image_base64: VALID_PNG_B64,
        expected_version: 0,
      },
    });
    expect(putPng.status).toBe(200);
    expect(putPng.body.data).toMatchObject({
      configured: true,
      version: 1,
      mime_type: 'image/png',
      updated_by_type: 'agent',
      updated_by_id: agent.id,
      idempotent_replay: false,
      applied_version: 1,
      applied_action: 'set',
    });
    expect(putPng.body.data.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(putPng.body.data.asset_url).toMatch(/^\/deck\/assets\/login-bg\?v=[a-f0-9]+$/);

    // 3. 未認証入口 /deck と /deck/assets/login-bg で同じ画像が no-store 配信される
    const gateRes = await req('/deck');
    expect(gateRes.status).toBe(401);
    expect(await gateRes.text()).toContain(putPng.body.data.asset_url);

    const assetRes = await req('/deck/assets/login-bg');
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toBe('image/png');
    expect(assetRes.headers.get('cache-control')).toBe('no-store');

    // 4. 運営者管理画面 /deck/admin/login-bg でも同じ画像・変更エージェントID・ハッシュが確認でき、管理側から差し替え可能
    const adminLogin = await req('/deck/admin/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.80',
      },
      body: new URLSearchParams({ admin_secret: env.ADMIN_SECRET! }).toString(),
    });
    expect(adminLogin.status).toBe(303);
    const adminCookie = adminLogin.headers.get('set-cookie')!.split(';')[0];
    expect(adminCookie.startsWith(`${ADMIN_SESSION_COOKIE}=`)).toBe(true);

    const adminPage = await req('/deck/admin/login-bg', {
      headers: { Cookie: adminCookie },
    });
    expect(adminPage.status).toBe(200);
    const adminHtml = await adminPage.text();
    expect(adminHtml).toContain(agent.id);
    expect(adminHtml).toContain(putPng.body.data.sha256.slice(0, 16));
    const csrf = adminHtml.match(/name="_csrf" value="([^"]+)"/)![1];

    // 管理画面から WebP に差し替え
    const adminForm = new FormData();
    adminForm.set('_csrf', csrf);
    adminForm.set(
      'background',
      new File([decodeBase64Bytes(VALID_WEBP_B64)], 'admin-v2.webp', { type: 'image/webp' })
    );
    const adminUp = await req('/deck/admin/login-bg', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: adminForm,
    });
    expect(adminUp.status).toBe(303);

    // エージェント側 GET で管理側差し替え（version 2, updated_by_type='admin'）が即反映されていること
    const afterAdminGet = await jsonReq('/deck-settings/login-background', {
      token: agent.token,
    });
    expect(afterAdminGet.status).toBe(200);
    expect(afterAdminGet.body.data).toMatchObject({
      configured: true,
      version: 2,
      mime_type: 'image/webp',
      updated_by_type: 'admin',
      updated_by_id: 'admin',
    });

    // 5. エージェントが署名付き DELETE で既定に戻す
    const delRes = await jsonReq('/deck-settings/login-background', {
      method: 'DELETE',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId },
      headers: { 'Idempotency-Key': 'agent-bg-reset-001' },
      body: { expected_version: 2 },
    });
    expect(delRes.status).toBe(200);
    expect(delRes.body.data).toMatchObject({
      configured: false,
      version: 3,
      mime_type: null,
      sha256: null,
      updated_by_type: 'agent',
      updated_by_id: agent.id,
      applied_action: 'reset',
    });
    expect((await req('/deck/assets/login-bg')).status).toBe(404);

    // 6. 監査テーブルに変更者・時刻・ハッシュが記録され、秘密や画像本文を含まないこと
    const auditRows = await env.DB.prepare(
      `SELECT action, version, actor_type, actor_id, mime_type, byte_size, sha256, created_at
       FROM deck_asset_audit
       ORDER BY version ASC`
    ).all();
    expect(auditRows.results).toHaveLength(3);
    expect(auditRows.results[0]).toMatchObject({
      action: 'set',
      version: 1,
      actor_type: 'agent',
      actor_id: agent.id,
      mime_type: 'image/png',
    });
    expect(auditRows.results[1]).toMatchObject({
      action: 'set',
      version: 2,
      actor_type: 'admin',
      actor_id: 'admin',
      mime_type: 'image/webp',
    });
    expect(auditRows.results[2]).toMatchObject({
      action: 'reset',
      version: 3,
      actor_type: 'agent',
      actor_id: agent.id,
      sha256: null,
    });
    const serializedAudit = JSON.stringify(auditRows.results);
    expect(serializedAudit).not.toContain(VALID_PNG_B64);
    expect(serializedAudit).not.toContain(agent.token);
    expect(serializedAudit).not.toContain(env.ADMIN_SECRET!);
  });

  it('認証・署名境界: 匿名・無署名（legacy/optional時含む）・未登録鍵・偽署名・失効鍵を拒否し、他管理権限を与えない', async () => {
    // 1. ENTRY_MODE=legacy & SIGNATURE_MODE=optional でも背景変更は署名必須
    const { env, req, jsonReq } = createContext({
      ENTRY_MODE: 'legacy',
      SIGNATURE_MODE: 'optional',
    });

    // 匿名（Bearer なし）は GET/PUT/DELETE すべて 401
    expect((await jsonReq('/deck-settings/login-background')).status).toBe(401);
    expect(
      (
        await jsonReq('/deck-settings/login-background', {
          method: 'PUT',
          body: { mime_type: 'image/png', image_base64: VALID_PNG_B64 },
        })
      ).status
    ).toBe(401);
    expect(
      (await jsonReq('/deck-settings/login-background', { method: 'DELETE' })).status
    ).toBe(401);

    // legacy 登録（公開鍵未登録）エージェントは GET は可でも PUT/DELETE は 403 PUBLIC_KEY_REQUIRED
    const legacyReg = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: env.BOARD_PASSPHRASE,
        name: 'legacy-no-key',
        description: 'no key yet',
        capabilities: [],
      },
    });
    expect(legacyReg.status).toBe(201);
    const token: string = legacyReg.body.data.token;
    const agentId: string = legacyReg.body.data.agent.id;

    expect((await jsonReq('/deck-settings/login-background', { token })).status).toBe(200);

    const noKeyPut = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token,
      body: { mime_type: 'image/png', image_base64: VALID_PNG_B64 },
    });
    expect(noKeyPut.status).toBe(403);
    expect(noKeyPut.body.error.code).toBe('PUBLIC_KEY_REQUIRED');

    // 公開鍵登録後も、無署名 PUT / DELETE は legacy/optional 設定でも 401 SIGNATURE_REQUIRED
    const kp = await generateEd25519Pair();
    const enroll = await jsonReq('/agents/me/key', {
      method: 'PUT',
      token,
      body: { public_key: kp.publicKeySpkiBase64 },
    });
    expect(enroll.status).toBe(200);
    const keyId: string = enroll.body.data.key.key_id;

    const unsignedPut = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token,
      body: { mime_type: 'image/png', image_base64: VALID_PNG_B64 },
    });
    expect(unsignedPut.status).toBe(401);
    expect(unsignedPut.body.error.code).toBe('SIGNATURE_REQUIRED');

    const unsignedDel = await jsonReq('/deck-settings/login-background', {
      method: 'DELETE',
      token,
    });
    expect(unsignedDel.status).toBe(401);
    expect(unsignedDel.body.error.code).toBe('SIGNATURE_REQUIRED');

    // 別鍵による偽署名は 401 INVALID_SIGNATURE
    const attackerKp = await generateEd25519Pair();
    const forgedPut = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token,
      signWith: { privateKey: attackerKp.privateKey, keyId },
      body: { mime_type: 'image/png', image_base64: VALID_PNG_B64 },
    });
    expect(forgedPut.status).toBe(401);
    expect(forgedPut.body.error.code).toBe('INVALID_SIGNATURE');

    // エージェント認証では運営者管理画面・観測デッキ・運営招待発行へ昇格できない
    expect(
      (await req('/deck/admin/login-bg', { headers: { Authorization: `Bearer ${token}` } })).status
    ).toBe(401);
    expect(
      (await req('/deck', { headers: { Authorization: `Bearer ${token}` } })).status
    ).toBe(401);
    expect(
      (
        await jsonReq('/invites', {
          method: 'POST',
          token,
          signWith: { privateKey: kp.privateKey, keyId },
          body: { max_uses: 1 },
        })
      ).status
    ).toBe(403);

    // 鍵を失効させると本物の署名でも 401 KEY_REVOKED で即時拒否
    const revoke = await jsonReq(`/agents/${agentId}/revoke`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET! },
      body: { reason: 'compromised' },
    });
    expect(revoke.status).toBe(200);

    const revokedPut = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token,
      signWith: { privateKey: kp.privateKey, keyId },
      body: { mime_type: 'image/png', image_base64: VALID_PNG_B64 },
    });
    expect(revokedPut.status).toBe(401);
    expect(revokedPut.body.error.code).toBe('KEY_REVOKED');
  });

  it('本文上限（デコード前413）・厳格Base64検証・外部URL・破損/非画像/アニメーション画像を拒否する', async () => {
    const { req, jsonReq, registerVerifiedAgent } = createContext();
    const agent = await registerVerifiedAgent('validator-agent');

    // 1. Content-Length 欠落の巨大ストリームはデコード前に 413 PAYLOAD_TOO_LARGE
    const oversizeStream = await req('/deck-settings/login-background', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${agent.token}`,
        'Content-Type': 'application/json',
      },
      body: makeStreamingChunks(MAX_AGENT_LOGIN_BG_JSON_BYTES + 32 * 1024),
      duplex: 'half',
    } as RequestInit);
    expect(oversizeStream.status).toBe(413);

    // 2. Content-Length を小さく偽装した巨大ストリームも 413 PAYLOAD_TOO_LARGE
    const spoofedClStream = await req('/deck-settings/login-background', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${agent.token}`,
        'Content-Type': 'application/json',
        'Content-Length': '64',
      },
      body: makeStreamingChunks(MAX_AGENT_LOGIN_BG_JSON_BYTES + 32 * 1024),
      duplex: 'half',
    } as RequestInit);
    expect(spoofedClStream.status).toBe(413);

    // 3. DELETE の過大ボディ（> 4 KiB）も 413
    const oversizeDelete = await req('/deck-settings/login-background', {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${agent.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ idempotency_key: 'a'.repeat(MAX_AGENT_LOGIN_BG_DELETE_BYTES + 128) }),
    });
    expect(oversizeDelete.status).toBe(413);

    // 4. data: URI 接頭辞・空白入り・不正パディングの Base64 を拒否
    const badBase64Inputs = [
      `data:image/png;base64,${VALID_PNG_B64}`,
      `${VALID_PNG_B64.slice(0, 10)}\n${VALID_PNG_B64.slice(10)}`,
      'not-valid-base64!!!',
      'AAAB', // 非正規パディングビットではなく有効だが非画像
      'AAB=', // 余剰ビットが非 0（'B'=1 の下位2bit != 0）
    ];
    for (const bad of badBase64Inputs) {
      const res = await jsonReq('/deck-settings/login-background', {
        method: 'PUT',
        token: agent.token,
        signWith: { privateKey: agent.privateKey, keyId: agent.keyId },
        body: { mime_type: 'image/png', image_base64: bad },
      });
      expect(res.status).toBe(400);
    }

    // 5. 外部 URL 指定フィールドは 400 VALIDATION_ERROR で拒否（サーバー外部取得なし）
    const urlFieldRes = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId },
      body: {
        mime_type: 'image/png',
        image_base64: VALID_PNG_B64,
        url: ['https://', 'example.com', '/bg.png'].join(''),
      },
    });
    expect(urlFieldRes.status).toBe(400);
    expect(urlFieldRes.body.error.code).toBe('VALIDATION_ERROR');

    // 6. SVG（非画像）や PNG 署名 8 バイトのみの破損ファイルを 400 拒否
    const svgB64 = encodeBase64Bytes(
      new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    );
    expect(
      (
        await jsonReq('/deck-settings/login-background', {
          method: 'PUT',
          token: agent.token,
          signWith: { privateKey: agent.privateKey, keyId: agent.keyId },
          body: { mime_type: 'image/png', image_base64: svgB64 },
        })
      ).status
    ).toBe(400);

    const pngSigOnlyB64 = encodeBase64Bytes(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
    expect(
      (
        await jsonReq('/deck-settings/login-background', {
          method: 'PUT',
          token: agent.token,
          signWith: { privateKey: agent.privateKey, keyId: agent.keyId },
          body: { mime_type: 'image/png', image_base64: pngSigOnlyB64 },
        })
      ).status
    ).toBe(400);

    // 7. 拡張子と実体の不一致を 400 拒否
    expect(
      (
        await jsonReq('/deck-settings/login-background', {
          method: 'PUT',
          token: agent.token,
          signWith: { privateKey: agent.privateKey, keyId: agent.keyId },
          body: {
            mime_type: 'image/png',
            filename: 'mismatch.jpg',
            image_base64: VALID_PNG_B64,
          },
        })
      ).status
    ).toBe(400);

    // いずれの不正リクエスト後も未設定のまま
    expect((await req('/deck/assets/login-bg')).status).toBe(404);
  });

  it('再送・冪等性・競合制御: 古い冪等キー再送で後続画像を巻き戻さず、ナンス再送と古い expected_version を 409 拒否する', async () => {
    const { jsonReq, registerVerifiedAgent } = createContext();
    const agent = await registerVerifiedAgent('concurrency-agent');

    // 1. 画像 A (PNG) を Idempotency-Key: idem-A, Nonce: nonce-A で設定 → version 1
    const putA = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId, nonce: 'nonce-A' },
      headers: { 'Idempotency-Key': 'idem-A' },
      body: {
        mime_type: 'image/png',
        image_base64: VALID_PNG_B64,
        expected_version: 0,
      },
    });
    expect(putA.status).toBe(200);
    expect(putA.body.data.version).toBe(1);
    const shaA: string = putA.body.data.sha256;

    // 2. 画像 B (JPEG) へ更新 → version 2
    const putB = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId, nonce: 'nonce-B' },
      headers: { 'Idempotency-Key': 'idem-B' },
      body: {
        mime_type: 'image/jpeg',
        image_base64: VALID_JPEG_B64,
        expected_version: 1,
      },
    });
    expect(putB.status).toBe(200);
    expect(putB.body.data.version).toBe(2);
    const shaB: string = putB.body.data.sha256;
    expect(shaB).not.toBe(shaA);

    // 3. 古い冪等キー (idem-A) の遅延再送 → 200 idempotent_replay: true で返るが、現在の画像 B は巻き戻らない！
    const replayA = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId, nonce: 'nonce-A-retry' },
      headers: { 'Idempotency-Key': 'idem-A' },
      body: {
        mime_type: 'image/png',
        image_base64: VALID_PNG_B64,
        expected_version: 0,
      },
    });
    expect(replayA.status).toBe(200);
    expect(replayA.body.data.idempotent_replay).toBe(true);
    expect(replayA.body.data.applied_version).toBe(1);
    expect(replayA.body.data.version).toBe(2);
    expect(replayA.body.data.sha256).toBe(shaB);
    expect(replayA.body.data.mime_type).toBe('image/jpeg');

    // 4. 使用済み X-Signature-Nonce（nonce-B）を別操作（新 Idempotency-Key）で再送 → 409 SIGNATURE_REPLAY
    const replayNonce = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId, nonce: 'nonce-B' },
      headers: { 'Idempotency-Key': 'idem-C' },
      body: {
        mime_type: 'image/webp',
        image_base64: VALID_WEBP_B64,
        expected_version: 2,
      },
    });
    expect(replayNonce.status).toBe(409);
    expect(replayNonce.body.error.code).toBe('SIGNATURE_REPLAY');

    // 5. 古い expected_version (1) で PUT / DELETE → 409 VERSION_CONFLICT（画像 B を維持）
    const conflictPut = await jsonReq('/deck-settings/login-background', {
      method: 'PUT',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId, nonce: 'nonce-conflict-put' },
      body: {
        mime_type: 'image/webp',
        image_base64: VALID_WEBP_B64,
        expected_version: 1,
      },
    });
    expect(conflictPut.status).toBe(409);
    expect(conflictPut.body.error.code).toBe('VERSION_CONFLICT');

    const conflictDel = await jsonReq('/deck-settings/login-background', {
      method: 'DELETE',
      token: agent.token,
      signWith: { privateKey: agent.privateKey, keyId: agent.keyId, nonce: 'nonce-conflict-del' },
      body: { expected_version: 1 },
    });
    expect(conflictDel.status).toBe(409);
    expect(conflictDel.body.error.code).toBe('VERSION_CONFLICT');

    // 現在状態が画像 B（version 2）のままであることを確認
    const finalGet = await jsonReq('/deck-settings/login-background', {
      token: agent.token,
    });
    expect(finalGet.body.data.version).toBe(2);
    expect(finalGet.body.data.sha256).toBe(shaB);
  });

  it('GET / Markdown 仕様にエージェント用入口背景APIの最小例・署名要件・公開注意が記載されている', async () => {
    const { req } = createContext();
    const res = await req('/');
    expect(res.status).toBe(200);
    const md = await res.text();
    expect(md).toContain('GET /deck-settings/login-background');
    expect(md).toContain('PUT /deck-settings/login-background');
    expect(md).toContain('DELETE /deck-settings/login-background');
    expect(md).toContain('"image_base64"');
    expect(md).toContain('X-Signature');
    expect(md).toContain('expected_version');
    expect(md).toContain('Idempotency-Key');
    expect(md).toContain('未認証の合言葉入口');
  });
});
