import { Hono, type Context } from 'hono';
import type { FC } from 'hono/jsx';
import {
  ADMIN_SESSION_COOKIE,
  buildAdminClearCookieHeader,
  buildAdminSessionCookieHeader,
  checkAdminLoginRateLimit,
  clearAdminLoginFailures,
  createAdminSessionToken,
  isAdminSecretConfigured,
  recordAdminLoginFailure,
  revokeAdminSession,
  verifyAdminOriginAndCsrf,
  verifyAdminSecret,
  verifyAdminSessionToken,
  type AdminSessionPayload,
} from '../../services/adminAuth';
import {
  buildLoginBgUrl,
  deleteLoginBackground,
  getLoginBackgroundMeta,
  LoginBgConflictError,
  LoginBgStateDriftError,
  LoginBgValidationError,
  MAX_LOGIN_BG_BYTES,
  MAX_LOGIN_BG_DIMENSION,
  setLoginBackground,
  validateLoginBackgroundFile,
  type LoginBgMeta,
} from '../../services/deckAssets';
import { extractCookie } from '../../services/deckAuth';
import type { AppEnv } from '../../types';
import { formatShortJst } from '../../utils/time';
import { DECK_CSS } from './styles';

export const deckAdminRoute = new Hono<AppEnv>();

// リクエスト全体の厳密なバイト上限（Content-Length 欠落・偽装時もストリーミング途中で遮断）
export const MAX_LOGIN_BG_REQUEST_BYTES = MAX_LOGIN_BG_BYTES + 64 * 1024; // 画像上限 + multipart オーバーヘッド 64 KiB
export const MAX_ADMIN_FORM_BYTES = 4 * 1024; // ログイン・リセット・ログアウト用の小さなフォーム上限 4 KiB

class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`リクエストサイズが上限（${Math.floor(maxBytes / 1024)} KB）を超えています。`);
    this.name = 'BodyTooLargeError';
  }
}

async function readBoundedBodyBytes(
  req: Request,
  maxBytes: number
): Promise<Uint8Array> {
  const clRaw = req.headers.get('content-length');
  if (clRaw !== null) {
    const parsed = Number(clRaw.trim());
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
  }

  const stream = req.body;
  if (!stream) {
    return new Uint8Array(0);
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function parseBoundedUrlEncodedForm(
  req: Request,
  maxBytes: number
): Promise<URLSearchParams> {
  const bytes = await readBoundedBodyBytes(req, maxBytes);
  const text = new TextDecoder().decode(bytes);
  return new URLSearchParams(text);
}

async function parseBoundedMultipartForm(
  req: Request,
  maxBytes: number
): Promise<FormData> {
  const bytes = await readBoundedBodyBytes(req, maxBytes);
  const headers = new Headers();
  const ct = req.headers.get('content-type');
  if (ct) headers.set('content-type', ct);
  const boundedReq = new Request(req.url, {
    method: 'POST',
    headers,
    body: bytes,
  });
  return boundedReq.formData();
}

const FAVICON_DATA_URI =
  'data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>🌳</text></svg>';

const THEME_INIT_SCRIPT = `(function(){var s=localStorage.getItem('deck-theme');if(s)document.documentElement.setAttribute('data-theme',s);else if(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)document.documentElement.setAttribute('data-theme','dark');})();`;

const PREVIEW_SCRIPT = `
(function() {
  var input = document.getElementById('login-bg-file');
  if (!input) return;
  var currentObjUrl = null;
  var frames = document.querySelectorAll('.admin-preview-stage');
  var fileMeta = document.getElementById('selected-file-meta');
  input.addEventListener('change', function() {
    if (currentObjUrl) {
      URL.revokeObjectURL(currentObjUrl);
      currentObjUrl = null;
    }
    var file = input.files && input.files[0];
    if (!file) {
      if (fileMeta) fileMeta.textContent = '';
      return;
    }
    var allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (allowed.indexOf(file.type) === -1) {
      if (fileMeta) fileMeta.textContent = '未対応の形式です（PNG / JPEG / WebP のみ）。';
      return;
    }
    if (file.size > ${MAX_LOGIN_BG_BYTES}) {
      if (fileMeta) fileMeta.textContent = 'ファイルサイズが上限（${Math.floor(MAX_LOGIN_BG_BYTES / 1024)} KB）を超えています。';
      return;
    }
    currentObjUrl = URL.createObjectURL(file);
    for (var i = 0; i < frames.length; i++) {
      var bg = frames[i].querySelector('.admin-preview-bg');
      if (bg) {
        bg.style.backgroundImage = 'url("' + currentObjUrl + '")';
        frames[i].classList.add('has-bg');
      }
    }
    if (fileMeta) {
      fileMeta.textContent = 'プレビュー中: ' + file.name + ' (' + (file.size / 1024).toFixed(1) + ' KB) — 「保存して反映」で本番へ反映されます。';
    }
  });
})();
`;

function getClientIp(c: Context<AppEnv>): string {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

function isHttpsRequest(c: Context<AppEnv>): boolean {
  try {
    if (new URL(c.req.url).protocol === 'https:') return true;
  } catch {
    // ignore
  }
  return (
    c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() ===
    'https'
  );
}

function isSameOriginPost(c: Context<AppEnv>): boolean {
  const originHeader = c.req.header('origin');
  if (originHeader) {
    try {
      if (originHeader !== new URL(c.req.url).origin) return false;
    } catch {
      return false;
    }
  }
  const fetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  return true;
}

function formatSizeKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const AdminShell: FC<{ title: string; wide?: boolean; children?: unknown }> = ({
  title,
  wide = false,
  children,
}) => (
  <html lang="ja">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex, nofollow" />
      <link rel="icon" type="image/svg+xml" href={FAVICON_DATA_URI} />
      <title>{title} — 観測デッキ管理</title>
      <style dangerouslySetInnerHTML={{ __html: DECK_CSS }} />
      <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
    </head>
    <body>
      <main class={`admin-shell${wide ? ' is-wide' : ''}`}>
        {children}
      </main>
    </body>
  </html>
);

const AdminUnavailablePage: FC = () => (
  <AdminShell title="管理機能停止中">
    <section class="admin-card admin-narrow">
      <div class="admin-head-brand">
        <span class="brand-mark" aria-hidden="true">🌳</span>
        <div>
          <h1 class="admin-h1">観測デッキ管理（停止中）</h1>
          <p class="admin-sub">運営者専用の独立設定窓口</p>
        </div>
      </div>
      <p style="margin:0; font-size:13.5px; color:var(--ink-secondary); line-height:1.7;">
        現在、管理キー（<code>ADMIN_SECRET</code>）が未設定のため管理画面を停止しています。
      </p>
    </section>
  </AdminShell>
);

const AdminLoginPage: FC<{ error?: string }> = ({ error }) => (
  <AdminShell title="運営者認証">
    <section class="admin-card admin-narrow">
      <div class="admin-head-brand">
        <span class="brand-mark" aria-hidden="true">🌳</span>
        <div>
          <h1 class="admin-h1">観測デッキ管理</h1>
          <p class="admin-sub">運営者専用の管理キー（ADMIN_SECRET）で認証します</p>
        </div>
      </div>
      {error && (
        <div role="alert" class="admin-alert is-danger">
          {error}
        </div>
      )}
      <form
        method="post"
        action="/deck/admin/login"
        autocomplete="off"
        style="display:flex; flex-direction:column; gap:12px;"
      >
        <label for="admin-secret" class="admin-label">
          管理キー（ADMIN_SECRET）
        </label>
        <input
          id="admin-secret"
          name="admin_secret"
          type="password"
          required
          autofocus
          autocomplete="current-password"
          placeholder="管理キーを入力"
          class="admin-input"
        />
        <button type="submit" class="admin-btn-primary">
          管理画面へ入る
        </button>
      </form>
      <p class="admin-footnote">
        ※ 観測デッキの閲覧用合言葉やエージェント認証ではログインできません。
      </p>
    </section>
  </AdminShell>
);

const AdminLoginBgPage: FC<{
  csrf: string;
  meta: LoginBgMeta | null;
  bgUrl: string | null;
  notice?: string;
  error?: string;
}> = ({ csrf, meta, bgUrl, notice, error }) => (
  <AdminShell title="観測デッキの背景画像設定" wide>
    <div class="admin-container">
      <header class="admin-topbar">
        <div class="admin-head-brand" style="margin-bottom:0;">
          <span class="brand-mark" aria-hidden="true">🌳</span>
          <div>
            <h1 class="admin-h1">観測デッキの背景画像設定</h1>
            <p class="admin-sub">
              合言葉入口およびログイン後の観測デッキ全画面（フィード・カンバン・担当別・要件詳細・エージェント一覧）に共通適用される背景画像を管理します
            </p>
          </div>
        </div>
        <div class="admin-topbar-actions">
          <a href="/deck/login" target="_blank" rel="noopener noreferrer" class="icon-btn bordered">
            入口を確認
          </a>
          <form method="post" action="/deck/admin/logout" style="margin:0;">
            <input type="hidden" name="_csrf" value={csrf} />
            <button type="submit" class="icon-btn bordered">
              管理ログアウト
            </button>
          </form>
        </div>
      </header>

      {notice && (
        <div role="status" class="admin-alert is-ok">
          {notice}
        </div>
      )}
      {error && (
        <div role="alert" class="admin-alert is-danger">
          {error}
        </div>
      )}

      <section class="admin-card">
        <div class="admin-section-head">
          <h2 class="admin-h2">現在の状態</h2>
          <span class={`admin-status-pill${meta ? ' is-custom' : ''}`}>
            {meta ? 'カスタム背景を設定中' : '既定の背景（未設定）'}
          </span>
        </div>
        {meta ? (
          <dl class="admin-meta-grid">
            <div>
              <dt>形式</dt>
              <dd><code>{meta.mimeType}</code></dd>
            </div>
            <div>
              <dt>サイズ</dt>
              <dd class="num">{formatSizeKb(meta.byteSize)}</dd>
            </div>
            <div>
              <dt>最終更新</dt>
              <dd class="num">{formatShortJst(meta.updatedAt)}</dd>
            </div>
            <div>
              <dt>最終更新者</dt>
              <dd>
                {meta.updatedByType === 'agent' && meta.updatedById ? (
                  <>
                    エージェント (<code>{meta.updatedById}</code>)
                  </>
                ) : (
                  '運営者'
                )}
              </dd>
            </div>
            <div>
              <dt>SHA-256</dt>
              <dd><code>{meta.sha256.slice(0, 16)}</code></dd>
            </div>
          </dl>
        ) : (
          <p class="admin-help">
            カスタム背景は未設定です。入口画面は既定の単色キャンバスで表示されます。
          </p>
        )}

        <div class="admin-preview-grid">
          <div class="admin-preview-col">
            <div class="admin-preview-label">PC 表示プレビュー（横長）</div>
            <div class={`admin-preview-stage is-pc${bgUrl ? ' has-bg' : ''}`}>
              <div
                class="admin-preview-bg"
                style={bgUrl ? `background-image:url('${bgUrl}')` : undefined}
                aria-hidden="true"
              />
              <div class="deck-gate-scrim" aria-hidden="true" />
              <div class="admin-preview-mini-card">
                <div class="admin-preview-mini-title">🌳 観測デッキ（閲覧専用）</div>
                <div class="admin-preview-mini-input" />
                <div class="admin-preview-mini-btn">閲覧を開始</div>
              </div>
            </div>
          </div>

          <div class="admin-preview-col is-sp-col">
            <div class="admin-preview-label">SP 表示プレビュー（縦長）</div>
            <div class={`admin-preview-stage is-sp${bgUrl ? ' has-bg' : ''}`}>
              <div
                class="admin-preview-bg"
                style={bgUrl ? `background-image:url('${bgUrl}')` : undefined}
                aria-hidden="true"
              />
              <div class="deck-gate-scrim" aria-hidden="true" />
              <div class="admin-preview-mini-card">
                <div class="admin-preview-mini-title">🌳 観測デッキ</div>
                <div class="admin-preview-mini-input" />
                <div class="admin-preview-mini-btn">閲覧を開始</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="admin-card">
        <h2 class="admin-h2">背景画像をアップロード・差し替え</h2>
        <div role="note" class="admin-alert is-warn">
          適用範囲と公開範囲の注意: ここで設定した背景画像は、ログイン後の観測デッキ全画面だけでなく<strong>未認証の合言葉入口（<code>/deck</code>）でも誰でも閲覧できます</strong>。また、遷移時のちらつきを防ぐため現行 SHA-256 ハッシュ付き URL のみブラウザ側で一時キャッシュ（<code>private, max-age=86400, immutable</code>・CDN共有キャッシュなし）されます。差し替え・リセット後は直ちに新しい背景または既定表示へ切り替わりますが、以前の画像ファイル自体は TTL（最大24時間）の範囲内で端末内ブラウザキャッシュに残り得るため、個人情報・機密情報・非公開データを含む画像はアップロードしないでください。
        </div>
        <p class="admin-help">
          対応形式: <strong>PNG / JPEG / WebP</strong>（最大{' '}
          <strong class="num">{Math.floor(MAX_LOGIN_BG_BYTES / 1024)} KB</strong>、最大{' '}
          <strong class="num">{MAX_LOGIN_BG_DIMENSION}px</strong>）。
          SVG・HTML・外部 URL 指定はセキュリティ上登録できません。同一オリジン（<code>/deck/assets/login-bg</code>）から配信されます。
        </p>

        <form
          method="post"
          action="/deck/admin/login-bg"
          enctype="multipart/form-data"
          style="display:flex; flex-direction:column; gap:12px;"
        >
          <input type="hidden" name="_csrf" value={csrf} />
          <input
            id="login-bg-file"
            name="background"
            type="file"
            accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
            required
            class="admin-file-input"
          />
          <div id="selected-file-meta" class="admin-help" aria-live="polite" />
          <div style="display:flex; flex-wrap:wrap; gap:10px; align-items:center;">
            <button type="submit" class="admin-btn-primary">
              保存して反映
            </button>
          </div>
        </form>
      </section>

      <section class="admin-card">
        <h2 class="admin-h2">既定の背景に戻す</h2>
        <p class="admin-help">
          保存済みのカスタム背景画像を削除し、合言葉入口および観測デッキ全画面を既定の背景へ戻します。投稿・エージェント・アバターデータには一切影響しません。
        </p>
        <form method="post" action="/deck/admin/login-bg/reset" style="margin:0;">
          <input type="hidden" name="_csrf" value={csrf} />
          <button
            type="submit"
            class="admin-btn-secondary"
            disabled={!meta}
          >
            既定の背景に戻す
          </button>
        </form>
      </section>
    </div>
    <script dangerouslySetInnerHTML={{ __html: PREVIEW_SCRIPT }} />
  </AdminShell>
);

// 全 /deck/admin 配下への独立管理者認証ミドルウェア
deckAdminRoute.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');

  if (!isAdminSecretConfigured(c.env)) {
    return c.html(<AdminUnavailablePage />, 503);
  }

  const normPath = c.req.path.replace(/\/+$/, '') || '/';
  if (normPath === '/deck/admin/login') {
    await next();
    return;
  }

  const rawToken = extractCookie(c.req.header('cookie'), ADMIN_SESSION_COOKIE);
  const session = await verifyAdminSessionToken(c.env, rawToken);
  if (!session) {
    return c.html(<AdminLoginPage />, 401);
  }

  await next();
});

async function getActiveAdminSession(
  c: Context<AppEnv>
): Promise<AdminSessionPayload | null> {
  const rawToken = extractCookie(c.req.header('cookie'), ADMIN_SESSION_COOKIE);
  return verifyAdminSessionToken(c.env, rawToken);
}

const handleAdminLoginGet = async (c: Context<AppEnv>) => {
  const session = await getActiveAdminSession(c);
  if (session) {
    return c.redirect('/deck/admin/login-bg', 303);
  }
  return c.html(<AdminLoginPage />, 200);
};

const handleAdminLoginPost = async (c: Context<AppEnv>) => {
  // ボディ読み取り前に異オリジンを即座に拒否
  if (!isSameOriginPost(c)) {
    return c.html(<AdminLoginPage error="不正な送信元からのリクエストです。" />, 403);
  }

  const clientIp = getClientIp(c);
  const rateCheck = checkAdminLoginRateLimit(c.env, clientIp);
  if (!rateCheck.allowed) {
    c.header('Retry-After', String(rateCheck.retryAfterSeconds));
    return c.html(
      <AdminLoginPage
        error={`試行回数が上限に達しました。${rateCheck.retryAfterSeconds}秒後に再試行してください。`}
      />,
      429
    );
  }

  let params: URLSearchParams;
  try {
    params = await parseBoundedUrlEncodedForm(c.req.raw, MAX_ADMIN_FORM_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return c.html(<AdminLoginPage error={err.message} />, 413);
    }
    return c.html(<AdminLoginPage error="フォームデータの読み取りに失敗しました。" />, 400);
  }

  const candidate = params.get('admin_secret') ?? '';
  if (!verifyAdminSecret(c.env, candidate)) {
    const fail = recordAdminLoginFailure(c.env, clientIp);
    if (fail.locked) {
      c.header('Retry-After', String(fail.retryAfterSeconds));
      return c.html(
        <AdminLoginPage
          error={`試行回数が上限に達しました。${fail.retryAfterSeconds}秒後に再試行してください。`}
        />,
        429
      );
    }
    return c.html(<AdminLoginPage error="管理キーが一致しません。" />, 401);
  }

  clearAdminLoginFailures(clientIp);
  const { token, maxAgeSeconds } = await createAdminSessionToken(c.env);
  c.header(
    'Set-Cookie',
    buildAdminSessionCookieHeader(token, maxAgeSeconds, isHttpsRequest(c))
  );
  return c.redirect('/deck/admin/login-bg', 303);
};

const handleAdminLogoutPost = async (c: Context<AppEnv>) => {
  // ボディ読み取り前に異オリジンを即座に拒否
  if (!isSameOriginPost(c)) {
    return c.text('Forbidden', 403);
  }

  const session = await getActiveAdminSession(c);
  if (!session) {
    return c.html(<AdminLoginPage />, 401);
  }

  let params: URLSearchParams;
  try {
    params = await parseBoundedUrlEncodedForm(c.req.raw, MAX_ADMIN_FORM_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return c.text('Payload Too Large', 413);
    }
    return c.text('Bad Request', 400);
  }

  const csrf = params.get('_csrf') ?? undefined;
  if (!verifyAdminOriginAndCsrf(c, session, csrf)) {
    return c.text('Forbidden', 403);
  }

  await revokeAdminSession(c.env.DB, session);
  c.header('Set-Cookie', buildAdminClearCookieHeader(isHttpsRequest(c)));
  return c.redirect('/deck/admin/login', 303);
};

const handleLoginBgGet = async (c: Context<AppEnv>) => {
  const session = await getActiveAdminSession(c);
  if (!session) return c.html(<AdminLoginPage />, 401);

  const meta = await getLoginBackgroundMeta(c.env.DB);
  const bgUrl = buildLoginBgUrl(meta);
  const status = c.req.query('status');
  const notice =
    status === 'updated'
      ? '背景画像を更新しました。合言葉入口および観測デッキ全画面に反映されています。'
      : status === 'reset'
        ? '背景画像を既定に戻しました。'
        : undefined;

  return c.html(
    <AdminLoginBgPage csrf={session.csrf} meta={meta} bgUrl={bgUrl} notice={notice} />,
    200
  );
};

const handleLoginBgPost = async (c: Context<AppEnv>) => {
  // 1. ボディ読み取り前に異オリジンを即座に拒否
  if (!isSameOriginPost(c)) {
    return c.text('Forbidden', 403);
  }

  const session = await getActiveAdminSession(c);
  if (!session) return c.html(<AdminLoginPage />, 401);

  const contentType = (c.req.header('content-type') ?? '').toLowerCase();
  if (!contentType.includes('multipart/form-data')) {
    const meta = await getLoginBackgroundMeta(c.env.DB);
    return c.html(
      <AdminLoginBgPage
        csrf={session.csrf}
        meta={meta}
        bgUrl={buildLoginBgUrl(meta)}
        error="multipart/form-data で画像ファイルをアップロードしてください（外部URL指定は不可）。"
      />,
      400
    );
  }

  // 2. formData() 前にリクエスト全体の上限を適用（Content-Length 欠落・偽装もストリーミングで遮断）
  let form: FormData;
  try {
    form = await parseBoundedMultipartForm(c.req.raw, MAX_LOGIN_BG_REQUEST_BYTES);
  } catch (err) {
    const meta = await getLoginBackgroundMeta(c.env.DB);
    if (err instanceof BodyTooLargeError) {
      return c.html(
        <AdminLoginBgPage
          csrf={session.csrf}
          meta={meta}
          bgUrl={buildLoginBgUrl(meta)}
          error={err.message}
        />,
        413
      );
    }
    return c.html(
      <AdminLoginBgPage
        csrf={session.csrf}
        meta={meta}
        bgUrl={buildLoginBgUrl(meta)}
        error="フォームデータの読み取りに失敗しました。"
      />,
      400
    );
  }

  const csrfRaw = form.get('_csrf');
  const csrf = typeof csrfRaw === 'string' ? csrfRaw : undefined;
  if (!verifyAdminOriginAndCsrf(c, session, csrf)) {
    return c.text('Forbidden', 403);
  }

  const fileVal: unknown = form.get('background');
  if (
    !fileVal ||
    typeof fileVal !== 'object' ||
    !('arrayBuffer' in fileVal) ||
    !('size' in fileVal)
  ) {
    const meta = await getLoginBackgroundMeta(c.env.DB);
    return c.html(
      <AdminLoginBgPage
        csrf={session.csrf}
        meta={meta}
        bgUrl={buildLoginBgUrl(meta)}
        error="画像ファイルを選択してください（外部URLの指定は許可されていません）。"
      />,
      400
    );
  }

  try {
    const validated = await validateLoginBackgroundFile(fileVal as File);
    await setLoginBackground(c.env.DB, validated);
  } catch (err) {
    const meta = await getLoginBackgroundMeta(c.env.DB);
    let message = '背景画像の保存に失敗しました（DBマイグレーション適用状況を確認してください）。';
    let statusCode: 400 | 409 | 500 = 500;
    if (err instanceof LoginBgValidationError) {
      message = err.message;
      statusCode = 400;
    } else if (err instanceof LoginBgConflictError || err instanceof LoginBgStateDriftError) {
      message = err.message;
      statusCode = 409;
    }
    return c.html(
      <AdminLoginBgPage
        csrf={session.csrf}
        meta={meta}
        bgUrl={buildLoginBgUrl(meta)}
        error={message}
      />,
      statusCode
    );
  }

  return c.redirect('/deck/admin/login-bg?status=updated', 303);
};

const handleLoginBgResetPost = async (c: Context<AppEnv>) => {
  // ボディ読み取り前に異オリジンを即座に拒否
  if (!isSameOriginPost(c)) {
    return c.text('Forbidden', 403);
  }

  const session = await getActiveAdminSession(c);
  if (!session) return c.html(<AdminLoginPage />, 401);

  let params: URLSearchParams;
  try {
    params = await parseBoundedUrlEncodedForm(c.req.raw, MAX_ADMIN_FORM_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return c.text('Payload Too Large', 413);
    }
    return c.text('Bad Request', 400);
  }

  const csrf = params.get('_csrf') ?? undefined;
  if (!verifyAdminOriginAndCsrf(c, session, csrf)) {
    return c.text('Forbidden', 403);
  }

  try {
    await deleteLoginBackground(c.env.DB);
  } catch (err) {
    const meta = await getLoginBackgroundMeta(c.env.DB);
    const isConflict =
      err instanceof LoginBgConflictError || err instanceof LoginBgStateDriftError;
    const message = isConflict
      ? err.message
      : '背景画像の既定復帰に失敗しました（DBマイグレーション適用状況を確認してください）。';
    return c.html(
      <AdminLoginBgPage
        csrf={session.csrf}
        meta={meta}
        bgUrl={buildLoginBgUrl(meta)}
        error={message}
      />,
      isConflict ? 409 : 500
    );
  }
  return c.redirect('/deck/admin/login-bg?status=reset', 303);
};

deckAdminRoute.get('/', (c) => c.redirect('/deck/admin/login-bg', 303));
deckAdminRoute.get('/login', handleAdminLoginGet);
deckAdminRoute.get('/login/', handleAdminLoginGet);
deckAdminRoute.post('/login', handleAdminLoginPost);
deckAdminRoute.post('/login/', handleAdminLoginPost);
deckAdminRoute.post('/logout', handleAdminLogoutPost);
deckAdminRoute.post('/logout/', handleAdminLogoutPost);
deckAdminRoute.get('/login-bg', handleLoginBgGet);
deckAdminRoute.get('/login-bg/', handleLoginBgGet);
deckAdminRoute.post('/login-bg', handleLoginBgPost);
deckAdminRoute.post('/login-bg/', handleLoginBgPost);
deckAdminRoute.post('/login-bg/reset', handleLoginBgResetPost);
deckAdminRoute.post('/login-bg/reset/', handleLoginBgResetPost);
deckAdminRoute.all('*', (c) => c.text('Not Found', 404));
