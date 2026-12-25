import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import {
  MAX_ADMIN_FORM_BYTES,
  MAX_LOGIN_BG_REQUEST_BYTES,
} from '../src/routes/deck/admin';
import {
  ADMIN_SESSION_COOKIE,
  resetAdminLoginRateLimits,
} from '../src/services/adminAuth';
import {
  LOGIN_BG_CACHE_MAX_AGE_SECONDS,
  MAX_LOGIN_BG_BYTES,
} from '../src/services/deckAssets';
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
  readFileSync(resolve(process.cwd(), 'migrations/0008_chat_bench.sql'), 'utf-8'),
].join('\n');

const fullMigrationsSql = [
  baseMigrationsSql,
  readFileSync(resolve(process.cwd(), 'migrations/0006_deck_assets.sql'), 'utf-8'),
].join('\n');

function decodeBase64Bytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

// 実際にデコード・表示可能な 2x2 PNG / JPEG / WebP バイナリ
const VALID_PNG_BYTES = decodeBase64Bytes(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGPUqkhgYGBgYmBgYGBgAAAMDAEG2VcxDwAAAABJRU5ErkJggg=='
);

const VALID_JPEG_BYTES = decodeBase64Bytes(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDnaKKKZ88f/9k='
);

const VALID_WEBP_BYTES = decodeBase64Bytes(
  'UklGRjAAAABXRUJQVlA4ICQAAABQAQCdASoCAAIAAUAmJaAABDOAAP7vdpf//KV/8bv92XMIAAA='
);

function patchPngDimensions(
  sourcePng: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const copy = new Uint8Array(sourcePng);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  // IHDR data starts at byte 16: width (u32be), height (u32be)
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return copy;
}

function insertPngChunkBeforeIend(
  sourcePng: Uint8Array,
  chunkType: string,
  payload: Uint8Array
): Uint8Array {
  // IEND chunk is always the final 12 bytes
  const head = sourcePng.slice(0, sourcePng.byteLength - 12);
  const iend = sourcePng.slice(sourcePng.byteLength - 12);
  const chunk = new Uint8Array(12 + payload.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, payload.byteLength, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = chunkType.charCodeAt(i);
  chunk.set(payload, 8);
  const out = new Uint8Array(head.byteLength + chunk.byteLength + iend.byteLength);
  out.set(head, 0);
  out.set(chunk, head.byteLength);
  out.set(iend, head.byteLength + chunk.byteLength);
  return out;
}

function buildWebpFromChunks(
  chunks: Array<{ fourcc: string; payload: Uint8Array }>
): Uint8Array {
  let bodyLen = 4; // 'WEBP'
  for (const c of chunks) {
    bodyLen += 8 + c.payload.byteLength + (c.payload.byteLength & 1);
  }
  const out = new Uint8Array(8 + bodyLen);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // 'RIFF'
  view.setUint32(4, bodyLen, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // 'WEBP'
  let offset = 12;
  for (const c of chunks) {
    for (let i = 0; i < 4; i++) out[offset + i] = c.fourcc.charCodeAt(i);
    view.setUint32(offset + 4, c.payload.byteLength, true);
    out.set(c.payload, offset + 8);
    offset += 8 + c.payload.byteLength + (c.payload.byteLength & 1);
  }
  return out;
}

function makeVp8xPayload(width: number, height: number, flags = 0): Uint8Array {
  const buf = new Uint8Array(10);
  buf[0] = flags;
  const w = width - 1;
  const h = height - 1;
  buf[4] = w & 0xff;
  buf[5] = (w >> 8) & 0xff;
  buf[6] = (w >> 16) & 0xff;
  buf[7] = h & 0xff;
  buf[8] = (h >> 8) & 0xff;
  buf[9] = (h >> 16) & 0xff;
  return buf;
}

function makeVp8Payload(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(12);
  buf[0] = 0x10; // keyframe (bit 0 == 0)
  buf[3] = 0x9d;
  buf[4] = 0x01;
  buf[5] = 0x2a;
  buf[6] = width & 0xff;
  buf[7] = (width >> 8) & 0x3f;
  buf[8] = height & 0xff;
  buf[9] = (height >> 8) & 0x3f;
  return buf;
}

function makeVp8lPayload(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(10);
  buf[0] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  const view = new DataView(buf.buffer);
  view.setUint32(1, bits, true);
  return buf;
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
      buf.fill(0x61); // 'a'
      sent += len;
      controller.enqueue(buf);
    },
  });
}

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

  it('認証境界: ADMIN_SECRET未設定は503、未認証は401で管理ログインフォームを表示し、閲覧合言葉・閲覧セッション・AI合言葉では管理画面に入れない', async () => {
    // 1. ADMIN_SECRET 未設定時は 503 フェイルクローズ
    const { req: reqNoAdmin } = createContext({ ADMIN_SECRET: undefined });
    expect((await reqNoAdmin('/deck/admin/login-bg')).status).toBe(503);
    expect((await reqNoAdmin('/deck/admin/login')).status).toBe(503);

    const { env, req } = createContext();

    // 2. 未認証は 401 で管理ログインフォームを直接表示（設定フォーム・CSRFトークンは出さない）
    const unauth = await req('/deck/admin/login-bg');
    expect(unauth.status).toBe(401);
    const unauthHtml = await unauth.text();
    expect(unauthHtml).toContain('action="/deck/admin/login"');
    expect(unauthHtml).toContain('name="admin_secret"');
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

  it('正当な管理操作: PNG/JPEG/WebP のアップロードと差し替え・no-store配信・公開範囲注意表示・既定復帰・ログアウトと鍵ローテ失効', async () => {
    const { env, req } = createContext();
    const { cookie, csrf, html } = await loginAsAdmin(req, env.ADMIN_SECRET!);

    // 管理キー文字列が HTML に漏れていないこと、プレビューと公開範囲注意が表示されること
    expect(html).not.toContain(env.ADMIN_SECRET!);
    expect(html).toContain('PC 表示プレビュー');
    expect(html).toContain('SP 表示プレビュー');
    expect(html).toContain('公開範囲の注意');
    expect(html).toContain('未認証の合言葉入口');

    // 1. 正当 PNG アップロード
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

    // 未認証入口で背景画像URLと可読性スクリームが表示される（業務データ・アバターは依然保護）
    const gateRes = await req('/deck');
    expect(gateRes.status).toBe(401);
    const gateHtml = await gateRes.text();
    const bgMatch = gateHtml.match(/\/deck\/assets\/login-bg\?v=[a-f0-9]{64}/);
    expect(bgMatch).toBeTruthy();
    expect(gateHtml).toContain('deck-gate-page has-bg');
    expect(gateHtml).toContain('deck-gate-scrim');
    expect(gateHtml).toContain('deck-gate-card');

    // 未認証で現行ハッシュ付き /deck/assets/login-bg?v=<sha256> はブラウザ向け private, immutable キャッシュ配信
    const assetPng = await req(bgMatch![0]);
    expect(assetPng.status).toBe(200);
    expect(assetPng.headers.get('content-type')).toBe('image/png');
    expect(assetPng.headers.get('cache-control')).toBe(
      `private, max-age=${LOGIN_BG_CACHE_MAX_AGE_SECONDS}, immutable`
    );
    expect(assetPng.headers.get('x-content-type-options')).toBe('nosniff');
    expect(assetPng.headers.get('content-security-policy')).toContain("default-src 'none'");

    // 無バージョン URL は互換保持しつつ no-store
    const assetPngNoVer = await req('/deck/assets/login-bg');
    expect(assetPngNoVer.status).toBe(200);
    expect(assetPngNoVer.headers.get('cache-control')).toBe('no-store');

    // アバターは引き続き未認証 401
    expect((await req('/deck/avatars/ag_dummy')).status).toBe(401);

    // 2. 正当 JPEG へ差し替え
    const formJpeg = new FormData();
    formJpeg.set('_csrf', csrf);
    formJpeg.set(
      'background',
      new File([VALID_JPEG_BYTES], 'sample-bg-v2.jpg', { type: 'image/jpeg' })
    );
    const upJpeg = await req('/deck/admin/login-bg', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: formJpeg,
    });
    expect(upJpeg.status).toBe(303);

    const assetJpeg = await req('/deck/assets/login-bg');
    expect(assetJpeg.status).toBe(200);
    expect(assetJpeg.headers.get('content-type')).toBe('image/jpeg');
    expect(assetJpeg.headers.get('cache-control')).toBe('no-store');

    // 3. 正当 WebP へ差し替え
    const formWebp = new FormData();
    formWebp.set('_csrf', csrf);
    formWebp.set(
      'background',
      new File([VALID_WEBP_BYTES], 'sample-bg-v3.webp', { type: 'image/webp' })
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
    expect(assetWebp.headers.get('cache-control')).toBe('no-store');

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

  it('構造破損・署名のみ・展開爆弾・SVG/HTML・過大画像・外部URLをすべて 400 拒否する', async () => {
    const { env, req } = createContext();
    const { cookie, csrf } = await loginAsAdmin(req, env.ADMIN_SECRET!, '203.0.113.52');

    const uploadFile = async (file: File) => {
      const form = new FormData();
      form.set('_csrf', csrf);
      form.set('background', file);
      return req('/deck/admin/login-bg', {
        method: 'POST',
        headers: { Cookie: cookie },
        body: form,
      });
    };

    // 1. SVG ファイル拒否
    expect(
      (
        await uploadFile(
          new File(
            ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
            'evil.svg',
            { type: 'image/svg+xml' }
          )
        )
      ).status
    ).toBe(400);

    // 2. PNG 偽装した HTML 拒否
    expect(
      (
        await uploadFile(
          new File(['<html><body><script>alert(1)</script></body></html>'], 'fake.png', {
            type: 'image/png',
          })
        )
      ).status
    ).toBe(400);

    // 3. PNG 署名 8 バイトのみの破損ファイル拒否
    const pngSigOnly = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(
      (await uploadFile(new File([pngSigOnly], 'sig-only.png', { type: 'image/png' }))).status
    ).toBe(400);

    // 4. 過大解像度 PNG（10000x10000 > 4096）拒否
    const oversizedDimPng = patchPngDimensions(VALID_PNG_BYTES, 10000, 10000);
    expect(
      (await uploadFile(new File([oversizedDimPng], 'huge-dim.png', { type: 'image/png' }))).status
    ).toBe(400);

    // 5. 総画素数上限超過 PNG（4000x4000 = 16,000,000 > 12,000,000）拒否
    const bombPixelsPng = patchPngDimensions(VALID_PNG_BYTES, 4000, 4000);
    expect(
      (await uploadFile(new File([bombPixelsPng], 'bomb-pixels.png', { type: 'image/png' }))).status
    ).toBe(400);

    // 6. 終端 EOI 欠落の破損 JPEG 拒否
    const truncatedJpeg = VALID_JPEG_BYTES.slice(0, VALID_JPEG_BYTES.length - 2);
    expect(
      (await uploadFile(new File([truncatedJpeg], 'broken.jpg', { type: 'image/jpeg' }))).status
    ).toBe(400);

    // 7. RIFF 長不一致・途中切断の破損 WebP 拒否
    const truncatedWebp = VALID_WEBP_BYTES.slice(0, VALID_WEBP_BYTES.length - 4);
    expect(
      (await uploadFile(new File([truncatedWebp], 'broken.webp', { type: 'image/webp' }))).status
    ).toBe(400);

    // 7a. WebP VP8X と実ビットストリーム寸法の不一致（VP8X 2x2 / VP8 5000x2 および 4x4）拒否
    const webpVp8xMismatchBomb = buildWebpFromChunks([
      { fourcc: 'VP8X', payload: makeVp8xPayload(2, 2) },
      { fourcc: 'VP8 ', payload: makeVp8Payload(5000, 2) },
    ]);
    expect(
      (await uploadFile(new File([webpVp8xMismatchBomb], 'vp8x-bomb.webp', { type: 'image/webp' }))).status
    ).toBe(400);
    const webpVp8xMismatchSmall = buildWebpFromChunks([
      { fourcc: 'VP8X', payload: makeVp8xPayload(2, 2) },
      { fourcc: 'VP8L', payload: makeVp8lPayload(4, 4) },
    ]);
    expect(
      (await uploadFile(new File([webpVp8xMismatchSmall], 'vp8x-diff.webp', { type: 'image/webp' }))).status
    ).toBe(400);

    // 7b. アニメーション WebP（VP8X animation flag / ANIM / ANMF のみ）拒否
    const webpAnimFlag = buildWebpFromChunks([
      { fourcc: 'VP8X', payload: makeVp8xPayload(2, 2, 0x02) },
      { fourcc: 'VP8L', payload: makeVp8lPayload(2, 2) },
    ]);
    expect(
      (await uploadFile(new File([webpAnimFlag], 'anim-flag.webp', { type: 'image/webp' }))).status
    ).toBe(400);
    const webpAnmfOnly = buildWebpFromChunks([
      { fourcc: 'VP8X', payload: makeVp8xPayload(2, 2) },
      { fourcc: 'ANMF', payload: new Uint8Array(16) },
    ]);
    expect(
      (await uploadFile(new File([webpAnmfOnly], 'anmf-only.webp', { type: 'image/webp' }))).status
    ).toBe(400);
    const webpAnimChunk = buildWebpFromChunks([
      { fourcc: 'VP8X', payload: makeVp8xPayload(2, 2) },
      { fourcc: 'ANIM', payload: new Uint8Array(6) },
      { fourcc: 'VP8L', payload: makeVp8lPayload(2, 2) },
    ]);
    expect(
      (await uploadFile(new File([webpAnimChunk], 'anim-chunk.webp', { type: 'image/webp' }))).status
    ).toBe(400);

    // 7c. WebP 重複 VP8X・競合 VP8/VP8L 拒否
    const webpDupVp8x = buildWebpFromChunks([
      { fourcc: 'VP8X', payload: makeVp8xPayload(2, 2) },
      { fourcc: 'VP8X', payload: makeVp8xPayload(2, 2) },
      { fourcc: 'VP8L', payload: makeVp8lPayload(2, 2) },
    ]);
    expect(
      (await uploadFile(new File([webpDupVp8x], 'dup-vp8x.webp', { type: 'image/webp' }))).status
    ).toBe(400);
    const webpConflictBitstream = buildWebpFromChunks([
      { fourcc: 'VP8 ', payload: makeVp8Payload(2, 2) },
      { fourcc: 'VP8L', payload: makeVp8lPayload(2, 2) },
    ]);
    expect(
      (await uploadFile(new File([webpConflictBitstream], 'conflict.webp', { type: 'image/webp' }))).status
    ).toBe(400);

    // 7d. APNG（acTL チャンク）および重複 IHDR PNG 拒否
    const apngBytes = insertPngChunkBeforeIend(VALID_PNG_BYTES, 'acTL', new Uint8Array(8));
    expect(
      (await uploadFile(new File([apngBytes], 'anim.png', { type: 'image/png' }))).status
    ).toBe(400);
    const dupIhdrPng = insertPngChunkBeforeIend(
      VALID_PNG_BYTES,
      'IHDR',
      VALID_PNG_BYTES.slice(16, 29)
    );
    expect(
      (await uploadFile(new File([dupIhdrPng], 'dup-ihdr.png', { type: 'image/png' }))).status
    ).toBe(400);

    // 7e. JPEG 重複 SOF0 および EOI 後の余計なデータ拒否
    const extraSof0 = new Uint8Array([
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x02, 0x01, 0x01, 0x11, 0x00,
    ]);
    const dupSofJpeg = new Uint8Array(VALID_JPEG_BYTES.byteLength + extraSof0.byteLength);
    dupSofJpeg.set(VALID_JPEG_BYTES.slice(0, 2), 0); // SOI
    dupSofJpeg.set(extraSof0, 2);
    dupSofJpeg.set(VALID_JPEG_BYTES.slice(2), 2 + extraSof0.byteLength);
    expect(
      (await uploadFile(new File([dupSofJpeg], 'dup-sof.jpg', { type: 'image/jpeg' }))).status
    ).toBe(400);
    const trailingJpeg = new Uint8Array(VALID_JPEG_BYTES.byteLength + 4);
    trailingJpeg.set(VALID_JPEG_BYTES, 0);
    trailingJpeg.set([0xde, 0xad, 0xbe, 0xef], VALID_JPEG_BYTES.byteLength);
    expect(
      (await uploadFile(new File([trailingJpeg], 'trailing.jpg', { type: 'image/jpeg' }))).status
    ).toBe(400);

    // 8. 過大ファイル（画像上限 + 1 バイト、リクエスト全体上限未満）を 400 拒否
    const bigBytes = new Uint8Array(MAX_LOGIN_BG_BYTES + 1);
    bigBytes.set(VALID_PNG_BYTES, 0);
    expect(
      (await uploadFile(new File([bigBytes], 'huge.png', { type: 'image/png' }))).status
    ).toBe(400);

    // 9. 任意外部 URL 文字列の送信を拒否
    const urlForm = new FormData();
    urlForm.set('_csrf', csrf);
    urlForm.set('background', ['https://', 'example.com', '/bg.png'].join(''));
    expect(
      (
        await req('/deck/admin/login-bg', {
          method: 'POST',
          headers: { Cookie: cookie },
          body: urlForm,
        })
      ).status
    ).toBe(400);

    // いずれの不正リクエスト後も背景は未設定のまま
    expect((await req('/deck/assets/login-bg')).status).toBe(404);
  });

  it('リクエスト全体上限（ストリーミング含む）・異オリジン事前拒否・CSRF検証が機能する', async () => {
    const { env, req } = createContext();
    const { cookie, csrf } = await loginAsAdmin(req, env.ADMIN_SECRET!, '203.0.113.55');

    // 1. CSRF トークン不一致を 403 拒否
    const badCsrfForm = new FormData();
    badCsrfForm.set('_csrf', 'invalid-csrf-token');
    badCsrfForm.set(
      'background',
      new File([VALID_PNG_BYTES], 'ok.png', { type: 'image/png' })
    );
    expect(
      (
        await req('/deck/admin/login-bg', {
          method: 'POST',
          headers: { Cookie: cookie },
          body: badCsrfForm,
        })
      ).status
    ).toBe(403);

    // 2. 異オリジン Origin はボディ読み取り前（過大ストリームでも）に 403 拒否
    const crossOriginOversize = await req('/deck/admin/login-bg', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: ['https://', 'evil.example'].join(''),
        'Content-Type': 'multipart/form-data; boundary=----test',
      },
      body: makeStreamingChunks(MAX_LOGIN_BG_REQUEST_BYTES + 128 * 1024),
      duplex: 'half',
    } as RequestInit);
    expect(crossOriginOversize.status).toBe(403);

    // 3. Content-Length 欠落のストリーミング過大アップロードを formData() 前に 413 拒否
    const chunkedOversize = await req('/deck/admin/login-bg', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'multipart/form-data; boundary=----test',
      },
      body: makeStreamingChunks(MAX_LOGIN_BG_REQUEST_BYTES + 32 * 1024),
      duplex: 'half',
    } as RequestInit);
    expect(chunkedOversize.status).toBe(413);

    // 4. Content-Length を小さく偽装したストリーミング過大アップロードも 413 拒否
    const spoofedClOversize = await req('/deck/admin/login-bg', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'multipart/form-data; boundary=----test',
        'Content-Length': '128',
      },
      body: makeStreamingChunks(MAX_LOGIN_BG_REQUEST_BYTES + 32 * 1024),
      duplex: 'half',
    } as RequestInit);
    expect(spoofedClOversize.status).toBe(413);

    // 5. 管理ログイン POST の過大ボディ（> 4 KiB）を 413 拒否
    const oversizeLogin = await req('/deck/admin/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': '203.0.113.56',
      },
      body: `admin_secret=${'x'.repeat(MAX_ADMIN_FORM_BYTES + 256)}`,
    });
    expect(oversizeLogin.status).toBe(413);

    // 6. 背景リセット POST の過大ボディ（> 4 KiB）を 413 拒否
    const oversizeReset = await req('/deck/admin/login-bg/reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
      },
      body: `_csrf=${csrf}&pad=${'y'.repeat(MAX_ADMIN_FORM_BYTES + 256)}`,
    });
    expect(oversizeReset.status).toBe(413);

    // 7. 背景リセット POST への異オリジンをボディ読み取り前に 403 拒否
    const crossSiteReset = await req('/deck/admin/login-bg/reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
        'Sec-Fetch-Site': 'cross-site',
      },
      body: `_csrf=${csrf}&pad=${'z'.repeat(MAX_ADMIN_FORM_BYTES + 256)}`,
    });
    expect(crossSiteReset.status).toBe(403);
  });

  it('観測デッキ全体適用: 認証後のメインフィード・カンバン・担当者別・エージェント一覧・要件詳細に背景が反映され、差し替え・既定復帰・未認証401保護が維持される', async () => {
    const { env, req } = createContext();

    // サンプルエージェントと要件を1件作成（要件詳細画面の検証用）
    await env.DB.prepare(
      `INSERT INTO agents (id, name, description, capabilities, token_hash, created_at)
       VALUES ('ag_bg_demo', 'demo-agent', '背景表示確認用エージェント', '["review"]', 'hash-demo', '2026-12-24T00:00:00.000Z')`
    ).run();
    await env.DB.prepare(
      `INSERT INTO requirements (id, title, status, creator_id, ball_holder_id, ball_held_since, priority, created_at, updated_at)
       VALUES ('req_bg_demo', '背景表示確認タスク', 'in_progress', 'ag_bg_demo', 'ag_bg_demo', '2026-12-24T00:00:00.000Z', 'normal', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
    ).run();

    // 閲覧セッションを取得
    const viewerLogin = await req('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.70',
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(viewerLogin.status).toBe(303);
    const viewerCookie = extractCookiePair(
      viewerLogin.headers.get('set-cookie'),
      DECK_SESSION_COOKIE
    );

    const deckPaths = [
      '/deck',
      '/deck?view=kanban',
      '/deck?view=by_holder',
      '/deck?view=agents',
      '/deck/requirements/req_bg_demo',
    ];

    // 1. 背景未設定時: 全認証画面は既定表示（deck-has-bg / deck-app-bg なし）
    for (const path of deckPaths) {
      const res = await req(path, { headers: { Cookie: viewerCookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain('<body class="deck-has-bg">');
      expect(html).not.toContain('<div class="deck-app-bg"');
      expect(html).not.toContain('/deck/assets/login-bg');
    }

    // 2. 管理者ログイン → PNG をアップロード
    const { cookie: adminCookie, csrf } = await loginAsAdmin(
      req,
      env.ADMIN_SECRET!,
      '203.0.113.71'
    );
    const formPng = new FormData();
    formPng.set('_csrf', csrf);
    formPng.set('background', new File([VALID_PNG_BYTES], 'deck-bg-v1.png', { type: 'image/png' }));
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: adminCookie }, body: formPng })).status
    ).toBe(303);

    // 入口の背景 URL を取得
    const gateV1 = await req('/deck');
    expect(gateV1.status).toBe(401);
    const gateV1Html = await gateV1.text();
    const bgUrlV1 = gateV1Html.match(/\/deck\/assets\/login-bg\?v=[a-f0-9]+/)?.[0];
    expect(bgUrlV1).toBeTruthy();

    // 認証後の全画面に同一背景URLと共通背景レイヤー・スクリームが適用される
    for (const path of deckPaths) {
      // 未認証は引き続き 401 保護
      expect((await req(path)).status).toBe(401);

      const res = await req(path, { headers: { Cookie: viewerCookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<body class="deck-has-bg">');
      expect(html).toContain('<div class="deck-app-bg"');
      expect(html).toContain('<div class="deck-app-scrim"');
      expect(html).toContain(bgUrlV1!);
    }

    // 3. JPEG に差し替え → 全画面の背景URLが即時更新される
    const formJpeg = new FormData();
    formJpeg.set('_csrf', csrf);
    formJpeg.set('background', new File([VALID_JPEG_BYTES], 'deck-bg-v2.jpg', { type: 'image/jpeg' }));
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: adminCookie }, body: formJpeg })).status
    ).toBe(303);

    const gateV2Html = await (await req('/deck')).text();
    const bgUrlV2 = gateV2Html.match(/\/deck\/assets\/login-bg\?v=[a-f0-9]+/)?.[0];
    expect(bgUrlV2).toBeTruthy();
    expect(bgUrlV2).not.toBe(bgUrlV1);

    for (const path of deckPaths) {
      const res = await req(path, { headers: { Cookie: viewerCookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(bgUrlV2!);
      expect(html).not.toContain(bgUrlV1!);
    }

    // 4. 既定に戻す → 全画面から背景レイヤーが消えて既定表示に戻る
    const resetRes = await req('/deck/admin/login-bg/reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: adminCookie,
      },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    expect(resetRes.status).toBe(303);

    for (const path of deckPaths) {
      const res = await req(path, { headers: { Cookie: viewerCookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain('<body class="deck-has-bg">');
      expect(html).not.toContain('<div class="deck-app-bg"');
      expect(html).not.toContain('/deck/assets/login-bg');
    }
  });

  it('背景画像キャッシュ制御とpreload: 現行SHA-256一致時のみprivate/immutable、無versionはno-store、旧/不正/リセット時は404+no-store、HTML/アバター/管理画面はno-storeと認証を維持する', async () => {
    const { env, req } = createContext();

    await env.DB.prepare(
      `INSERT INTO agents (id, name, description, capabilities, token_hash, created_at)
       VALUES ('ag_cache_demo', 'cache-agent', 'キャッシュ検証用', '["qa"]', 'hash-cache-demo', '2026-12-24T00:00:00.000Z')`
    ).run();
    await env.DB.prepare(
      `INSERT INTO requirements (id, title, status, creator_id, ball_holder_id, ball_held_since, priority, created_at, updated_at)
       VALUES ('req_cache_demo', 'キャッシュ回帰確認', 'in_progress', 'ag_cache_demo', 'ag_cache_demo', '2026-12-24T00:00:00.000Z', 'normal', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
    ).run();

    const viewerLogin = await req('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.80',
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(viewerLogin.status).toBe(303);
    const viewerCookie = extractCookiePair(
      viewerLogin.headers.get('set-cookie'),
      DECK_SESSION_COOKIE
    );

    // 未設定時: preload なし、HTML は private, no-store
    const unconfGate = await req('/deck');
    expect(unconfGate.status).toBe(401);
    expect(unconfGate.headers.get('cache-control')).toBe('private, no-store');
    expect(await unconfGate.text()).not.toContain('rel="preload"');

    const unconfFeed = await req('/deck', { headers: { Cookie: viewerCookie } });
    expect(unconfFeed.status).toBe(200);
    expect(unconfFeed.headers.get('cache-control')).toBe('private, no-store');
    expect(await unconfFeed.text()).not.toContain('rel="preload"');

    // 1. PNG を登録
    const { cookie: adminCookie, csrf } = await loginAsAdmin(
      req,
      env.ADMIN_SECRET!,
      '203.0.113.81'
    );
    const formPng = new FormData();
    formPng.set('_csrf', csrf);
    formPng.set('background', new File([VALID_PNG_BYTES], 'cache-v1.png', { type: 'image/png' }));
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: adminCookie }, body: formPng })).status
    ).toBe(303);

    // 同じ画像で全画面（入口 + 認証後各画面）が同一の64桁SHA-256付きURLとpreloadを出力し、HTMLは private, no-store を維持
    const gateV1Res = await req('/deck');
    expect(gateV1Res.status).toBe(401);
    expect(gateV1Res.headers.get('cache-control')).toBe('private, no-store');
    const gateV1Html = await gateV1Res.text();
    const v1Match = gateV1Html.match(/\/deck\/assets\/login-bg\?v=([a-f0-9]{64})/);
    expect(v1Match).toBeTruthy();
    const bgUrlV1 = v1Match![0];
    const hashV1 = v1Match![1];
    expect(gateV1Html).toContain(
      `<link rel="preload" as="image" href="${bgUrlV1}" fetchpriority="high"/>`
    );

    for (const path of ['/deck', '/deck?view=kanban', '/deck?view=agents', '/deck/requirements/req_cache_demo']) {
      const res = await req(path, { headers: { Cookie: viewerCookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      const html = await res.text();
      expect(html).toContain(
        `<link rel="preload" as="image" href="${bgUrlV1}" fetchpriority="high"/>`
      );
      expect(html).toContain(`background-image:url(&#39;${bgUrlV1}&#39;)`);
    }

    // 現行ハッシュ一致: 200 + private, max-age=..., immutable（public/s-maxage なし）
    const hitV1 = await req(bgUrlV1);
    expect(hitV1.status).toBe(200);
    const ccV1 = hitV1.headers.get('cache-control') ?? '';
    expect(ccV1).toBe(`private, max-age=${LOGIN_BG_CACHE_MAX_AGE_SECONDS}, immutable`);
    expect(ccV1).not.toContain('public');
    expect(ccV1).not.toContain('s-maxage');

    // 無バージョン URL: 200 + no-store（互換保持）
    const noVerV1 = await req('/deck/assets/login-bg');
    expect(noVerV1.status).toBe(200);
    expect(noVerV1.headers.get('cache-control')).toBe('no-store');

    // 不正・短縮・大文字・重複・不一致ハッシュ: すべて 404 + no-store
    const badUrls = [
      '/deck/assets/login-bg?v=',
      `/deck/assets/login-bg?v=${hashV1.slice(0, 12)}`,
      `/deck/assets/login-bg?v=${hashV1.toUpperCase()}`,
      '/deck/assets/login-bg?v=not-a-valid-sha256-hash',
      `/deck/assets/login-bg?v=${'0'.repeat(64)}`,
      `/deck/assets/login-bg?v=${hashV1}&v=${hashV1}`,
    ];
    for (const badUrl of badUrls) {
      const r = await req(badUrl);
      expect(r.status).toBe(404);
      expect(r.headers.get('cache-control')).toBe('no-store');
    }

    // 2. JPEG に差し替え
    const formJpeg = new FormData();
    formJpeg.set('_csrf', csrf);
    formJpeg.set('background', new File([VALID_JPEG_BYTES], 'cache-v2.jpg', { type: 'image/jpeg' }));
    expect(
      (await req('/deck/admin/login-bg', { method: 'POST', headers: { Cookie: adminCookie }, body: formJpeg })).status
    ).toBe(303);

    const feedV2Html = await (await req('/deck', { headers: { Cookie: viewerCookie } })).text();
    const v2Match = feedV2Html.match(/\/deck\/assets\/login-bg\?v=([a-f0-9]{64})/);
    expect(v2Match).toBeTruthy();
    const bgUrlV2 = v2Match![0];
    expect(bgUrlV2).not.toBe(bgUrlV1);
    expect(feedV2Html).toContain(
      `<link rel="preload" as="image" href="${bgUrlV2}" fetchpriority="high"/>`
    );

    // 旧ハッシュ URL に新画像を返さない・キャッシュさせない（404 + no-store）
    const staleV1 = await req(bgUrlV1);
    expect(staleV1.status).toBe(404);
    expect(staleV1.headers.get('cache-control')).toBe('no-store');

    // 新ハッシュ URL は 200 + private, immutable
    const hitV2 = await req(bgUrlV2);
    expect(hitV2.status).toBe(200);
    expect(hitV2.headers.get('content-type')).toBe('image/jpeg');
    expect(hitV2.headers.get('cache-control')).toBe(
      `private, max-age=${LOGIN_BG_CACHE_MAX_AGE_SECONDS}, immutable`
    );

    // 3. リセット後: 旧URL・新URL・無バージョンURLすべて 404 + no-store、HTMLからpreloadとURLが消える
    const resetRes = await req('/deck/admin/login-bg/reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: adminCookie,
      },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    expect(resetRes.status).toBe(303);

    for (const url of [bgUrlV1, bgUrlV2, '/deck/assets/login-bg']) {
      const r = await req(url);
      expect(r.status).toBe(404);
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
    const afterResetHtml = await (await req('/deck', { headers: { Cookie: viewerCookie } })).text();
    expect(afterResetHtml).not.toContain('rel="preload"');
    expect(afterResetHtml).not.toContain('/deck/assets/login-bg');

    // 4. 管理画面・アバター・認証境界は引き続き private, no-store / 401 保護を維持
    const adminRes = await req('/deck/admin/login-bg', { headers: { Cookie: adminCookie } });
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get('cache-control')).toBe('private, no-store');
    expect((await req('/deck/avatars/ag_cache_demo')).status).toBe(401);
    expect((await req('/deck/requirements/req_cache_demo')).status).toBe(401);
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
