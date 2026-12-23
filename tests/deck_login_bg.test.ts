import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import {
  ADMIN_SESSION_COOKIE,
  resetAdminLoginRateLimits,
} from '../src/services/adminAuth';
import { MAX_LOGIN_BG_BYTES } from '../src/services/deckAssets';
import {
  DECK_SESSION_COOKIE,
  resetDeckLoginRateLimits,
} from '../src/services/deckAuth';
import type { Bindings } from '../src/types';
import { createSqliteD1 } from './d1-shim';

const baseMigrationsSql = [
  readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0002_artifact_message_link.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0003_agent_avatars.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0004_three_layer_entry.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0005_deck_sessions.sql'), 'utf-8'),
].join('\n');

const fullMigrationsSql = [
  baseMigrationsSql,
  readFileSync(resolve(process.cwd(), 'migrations/0006_deck_assets.sql'), 'utf-8'),
].join('\n');

// 最小の正当 PNG バイナリ（1x1）
const VALID_PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  ),
  (c) => c.charCodeAt(0)
);

// 最小の正当 WebP バイナリ（RIFF....WEBPVP8L）
const VALID_WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56,
  0x50, 0x38, 0x4c, 0x0d, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x10, 0x07,
  0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0x00,
]);

function createContext(
  overrides: Partial<Bindings> = {},
  sql: string = fullMigrationsSql
) {
  const env: Bindings = {
    DB: createSqliteD1(sql),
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
  return { env, app, req };
}

function extractCookiePair(setCookie: string | null, name: string): string {
  expect(setCookie).toBeTruthy();
  const first = setCookie!.split(';')[0];
  expect(first.startsWith(`${name}=`)).toBe(true);
  return first;
}

function extractCsrf(html: string): string {
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  expect(m).toBeTruthy();
  return m![1];
}

async function loginAsAdmin(
  req: (path: string, init?: RequestInit) => Promise<Response>,
  adminSecret: string,
  ip = '203.0.113.50'
) {
  const res = await req('/deck/admin/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-forwarded-proto': 'https',
      'cf-connecting-ip': ip,
    },
    body: new URLSearchParams({ admin_secret: adminSecret }).toString(),
  });
  expect(res.status).toBe(303);
  const setCookie = res.headers.get('set-cookie') ?? '';
  expect(setCookie).toContain('HttpOnly');
  expect(setCookie).toContain('SameSite=Strict');
  expect(setCookie).toContain('Path=/deck/admin');
  expect(setCookie).toContain('Secure');
  const cookie = extractCookiePair(setCookie, ADMIN_SESSION_COOKIE);
  const page = await req('/deck/admin/login-bg', {
    headers: { Cookie: cookie },
  });
  expect(page.status).toBe(200);
  const html = await page.text();
  const csrf = extractCsrf(html);
  return { cookie, csrf, html };
}

describe('観測デッキ入口の背景画像設定（管理者専用・安全検証・フォールバック）', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
    resetDeckLoginRateLimits();
    resetAdminLoginRateLimits();
  });

  it('未設定・0006未適用環境でも入口は既定表示で正常稼働し、背景エンドポイントは404を返す', async () => {
    const { req: reqWithout0006 } = createContext({}, baseMigrationsSql);
    const gateNoTable = await reqWithout0006('/deck');
    expect(gateNoTable.status).toBe(401);
    const htmlNoTable = await gateNoTable.text();
    expect(htmlNoTable).toContain('観測デッキ（閲覧専用）');
    expect(htmlNoTable).not.toContain('/deck/assets/login-bg');

    const assetNoTable = await reqWithout0006('/deck/assets/login-bg');
    expect(assetNoTable.status).toBe(404);

    const { req } = createContext();
    const gateEmpty = await req('/deck');
    expect(gateEmpty.status).toBe(401);
    expect(await gateEmpty.text()).not.toContain('/deck/assets/login-bg');
    expect((await req('/deck/assets/login-bg')).status).toBe(404);
  });

  it('認証境界: ADMIN_SECRET未設定は503、未認証・閲覧合言葉・閲覧セッション・AI合言葉では管理画面に入れない', async () => {
    // 1. ADMIN_SECRET 未設定時は 503 フェイルクローズ
    const { req: reqNoAdmin } = createContext({ ADMIN_SECRET: undefined });
    expect((await reqNoAdmin('/deck/admin/login-bg')).status).toBe(503);
    expect((await reqNoAdmin('/deck/admin/login')).status).toBe(503);

    const { env, req } = createContext();

    // 2. 未認証は 401（設定フォーム・CSRFトークンを出さない）
    const unauth = await req('/deck/admin/login-bg');
    expect(unauth.status).toBe(401);
    const unauthHtml = await unauth.text();
    expect(unauthHtml).not.toContain('name="_csrf"');
    expect(unauthHtml).not.toContain('name="background"');

    // 3. DECK_PASSPHRASE や BOARD_PASSPHRASE では /deck/admin/login に入れない
    for (const wrong of [env.DECK_PASSPHRASE!, env.BOARD_PASSPHRASE]) {
      const r = await req('/deck/admin/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'cf-connecting-ip': '203.0.113.60',
        },
        body: new URLSearchParams({ admin_secret: wrong }).toString(),
      });
      expect(r.status).toBe(401);
    }

    // 4. 正当な観測デッキ閲覧セッション Cookie を持っていても管理画面・更新 POST は 401 拒否
    const viewerLogin = await req('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.61',
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(viewerLogin.status).toBe(303);
    const viewerCookie = extractCookiePair(
      viewerLogin.headers.get('set-cookie'),
      DECK_SESSION_COOKIE
    );

    expect(
      (await req('/deck/admin/login-bg', { headers: { Cookie: viewerCookie } })).status
    ).toBe(401);
    expect(
      (
        await req('/deck/admin/login-bg/reset', {
          method: 'POST',
          headers: { Cookie: viewerCookie },
        })
      ).status
    ).toBe(401);
  });

  it('正当な管理操作: アップロード → 入口背景表示(PC/SPプレビュー含む) → 差し替え → 既定復帰 → ログアウトと鍵ローテ失効', async () => {
    const { env, req } = createContext();
    const { cookie, csrf, html } = await loginAsAdmin(req, env.ADMIN_SECRET!);

    // 管理キー文字列が HTML に漏れていないこと
    expect(html).not.toContain(env.ADMIN_SECRET!);
    expect(html).toContain('PC 表示プレビュー');
    expect(html).toContain('SP 表示プレビュー');

    // 1. PNG アップロード
    const formPng = new FormData();
    formPng.set('_csrf', csrf);
    formPng.set(
      'background',
      new File([VALID_PNG_BYTES], 'sample-bg.png', { type: 'image/png' })
    );
    const upPng = await req('/deck/admin/login-bg', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: formPng,
    });
    expect(upPng.status).toBe(303);
    expect(upPng.headers.get('location')).toBe('/deck/admin/login-bg?status=updated');

    // 2. 未認証入口で背景画像URLと可読性スクリームが表示される（業務データ・アバターは依然保護）
    const gateRes = await req('/deck');
    expect(gateRes.status).toBe(401);
    const gateHtml = await gateRes.text();
    const bgMatch = gateHtml.match(/\/deck\/assets\/login-bg\?v=[a-f0-9]+/);
    expect(bgMatch).toBeTruthy();
    expect(gateHtml).toContain('deck-gate-page has-bg');
    expect(gateHtml).toContain('deck-gate-scrim');
    expect(gateHtml).toContain('deck-gate-card');

    // 未認証で /deck/assets/login-bg のみ 200 配信（厳格ヘッダー付き）
    const assetPng = await req(bgMatch![0]);
    expect(assetPng.status).toBe(200);
    expect(assetPng.headers.get('content-type')).toBe('image/png');
    expect(assetPng.headers.get('x-content-type-options')).toBe('nosniff');
    expect(assetPng.headers.get('content-security-policy')).toContain("default-src 'none'");

    // アバターは引き続き未認証 401
    expect((await req('/deck/avatars/ag_dummy')).status).toBe(401);

    // 3. WebP へ差し替え
    const formWebp = new FormData();
    formWebp.set('_csrf', csrf);
    formWebp.set(
      'background',
      new File([VALID_WEBP_BYTES], 'sample-bg-v2.webp', { type: 'image/webp' })
    );
    const upWebp = await req('/deck/admin/login-bg', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: formWebp,
    });
    expect(upWebp.status).toBe(303);

    const assetWebp = await req('/deck/assets/login-bg');
    expect(assetWebp.status).toBe(200);
    expect(assetWebp.headers.get('content-type')).toBe('image/webp');

    // 4. 既定に戻す
    const resetRes = await req('/deck/admin/login-bg/reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
      },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    expect(resetRes.status).toBe(303);
    expect(resetRes.headers.get('location')).toBe('/deck/admin/login-bg?status=reset');
    expect((await req('/deck/assets/login-bg')).status).toBe(404);
    expect(await (await req('/deck')).text()).not.toContain('/deck/assets/login-bg');

    // 5. ログアウトで管理セッションがサーバー側失効
    const logoutRes = await req('/deck/admin/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
      },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    expect(logoutRes.status).toBe(303);
    expect((await req('/deck/admin/login-bg', { headers: { Cookie: cookie } })).status).toBe(401);

    // 6. 再ログイン後、ADMIN_SECRET ローテーションで既存セッションが即時無効化
    const second = await loginAsAdmin(req, env.ADMIN_SECRET!, '203.0.113.51');
    env.ADMIN_SECRET = 'rotated-admin-secret-demo';
    expect(
      (await req('/deck/admin/login-bg', { headers: { Cookie: second.cookie } })).status
    ).toBe(401);
  });

  it('悪意あるファイル・偽装拡張子・過大データ・外部URL・CSRF/異オリジンをすべて拒否する', async () => {
    const { env, req } = createContext();
    const { cookie, csrf } = await loginAsAdmin(req, env.ADMIN_SECRET!, '203.0.113.52');

    // 1. SVG ファイル拒否
    const svgForm = new FormData();
    svgForm.set('_csrf', csrf);
    svgForm.set(
      'background',
      new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], 'evil.svg', {
        type: 'image/svg+xml',
      })
    );
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: cookie }, body: svgForm })).status
    ).toBe(400);

    // 2. PNG 偽装した HTML / SVG 拒否（マジックバイト検証）
    const spoofForm = new FormData();
    spoofForm.set('_csrf', csrf);
    spoofForm.set(
      'background',
      new File(['<html><body><script>alert(1)</script></body></html>'], 'fake.png', {
        type: 'image/png',
      })
    );
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: cookie }, body: spoofForm })).status
    ).toBe(400);

    // 3. 過大ファイル（上限 + 1 バイト）拒否
    const bigBytes = new Uint8Array(MAX_LOGIN_BG_BYTES + 1);
    bigBytes.set(VALID_PNG_BYTES, 0);
    const bigForm = new FormData();
    bigForm.set('_csrf', csrf);
    bigForm.set('background', new File([bigBytes], 'huge.png', { type: 'image/png' }));
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: cookie }, body: bigForm })).status
    ).toBe(400);

    // 4. 任意外部 URL 文字列の送信を拒否
    const urlForm = new FormData();
    urlForm.set('_csrf', csrf);
    urlForm.set('background', ['https://', 'example.com', '/bg.png'].join(''));
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: cookie }, body: urlForm })).status
    ).toBe(400);

    // 5. CSRF トークン欠落・不一致を 403 拒否
    const badCsrfForm = new FormData();
    badCsrfForm.set('_csrf', 'invalid-csrf-token');
    badCsrfForm.set(
      'background',
      new File([VALID_PNG_BYTES], 'ok.png', { type: 'image/png' })
    );
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: cookie }, body: badCsrfForm })).status
    ).toBe(403);

    // 6. 異オリジン Origin ヘッダーを 403 拒否
    const crossOriginForm = new FormData();
    crossOriginForm.set('_csrf', csrf);
    crossOriginForm.set(
      'background',
      new File([VALID_PNG_BYTES], 'ok.png', { type: 'image/png' })
    );
    expect(
      (
        await req('/deck/admin/login-bg', {
          method: 'POST',
          headers: {
            Cookie: cookie,
            Origin: ['https://', 'evil.example'].join(''),
          },
          body: crossOriginForm,
        })
      ).status
    ).toBe(403);

    // いずれの不正リクエスト後も背景は未設定のまま
    expect((await req('/deck/assets/login-bg')).status).toBe(404);
  });

  it('切り戻し互換: deck_assets テーブル削除後も観測デッキ入口と認証は正常動作する', async () => {
    const { env, req } = createContext();
    const { cookie, csrf } = await loginAsAdmin(req, env.ADMIN_SECRET!, '203.0.113.53');

    const formPng = new FormData();
    formPng.set('_csrf', csrf);
    formPng.set('background', new File([VALID_PNG_BYTES], 'bg.png', { type: 'image/png' }));
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: cookie }, body: formPng })).status
    ).toBe(303);

    // 切り戻し（テーブル削除）をシミュレート
    await env.DB.prepare(`DROP TABLE IF EXISTS deck_assets`).run();

    expect((await req('/deck/assets/login-bg')).status).toBe(404);
    const gate = await req('/deck');
    expect(gate.status).toBe(401);
    expect(await gate.text()).not.toContain('/deck/assets/login-bg');

    const loginRes = await req('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.54',
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(loginRes.status).toBe(303);
  });
});
