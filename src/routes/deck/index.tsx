import { Hono, type Context } from 'hono';
import type { FC } from 'hono/jsx';
import { getAgentAvatar, listAgents } from '../../services/agents';
import {
  buildLoginBgUrl,
  getLoginBackgroundBinary,
  getLoginBackgroundMeta,
  LOGIN_BG_CACHE_MAX_AGE_SECONDS,
  LOGIN_BG_HASH_PATTERN,
} from '../../services/deckAssets';
import {
  buildDeckClearCookieHeader,
  buildDeckSessionCookieHeader,
  checkDeckLoginRateLimit,
  clearDeckLoginFailures,
  createDeckSessionToken,
  DECK_SESSION_COOKIE,
  extractCookie,
  isDeckAuthDisabled,
  isDeckPassphraseConfigured,
  recordDeckLoginFailure,
  revokeDeckSession,
  verifyDeckPassphrase,
  verifyDeckSessionToken,
} from '../../services/deckAuth';
import {
  listBenchThreads,
  type BenchThreadSummaryView,
} from '../../services/bench';
import {
  getRequirementDetail,
  listRequirements,
  type RequirementSummaryView,
} from '../../services/requirements';
import {
  STATUS_LABELS,
  type AgentPublic,
  type AppEnv,
  type ArtifactKind,
  type RequirementStatus,
} from '../../types';
import { buildAuthenticatedImageResponse } from '../../utils/httpCache';
import { getConfigNumber } from '../../utils/response';
import {
  formatDurationJa,
  formatRelativeJa,
  formatRemainingJa,
  formatShortJst,
} from '../../utils/time';
import {
  AgentAvatar,
  ArtifactKindIcon,
  IconAlert,
  IconArrowLeft,
  IconArrowUpRight,
  IconBench,
  IconCheck,
  IconChevronRight,
  IconClock,
  IconClose,
  IconCornerUpLeft,
  IconHand,
  IconKanban,
  IconList,
  IconPaperclip,
  IconRadar,
  IconSprout,
  IconSwap,
  IconTheme,
  IconUserCircle,
  IconUsers,
} from './icons';
import { DECK_CSS } from './styles';

export const deckRoute = new Hono<AppEnv>();

const STATUS_ORDER: RequirementStatus[] = [
  'requested',
  'in_progress',
  'on_hold',
  'done',
  'cancelled',
];

const ARTIFACT_KIND_LABELS: Record<ArtifactKind, string> = {
  doc: 'ドキュメント',
  sheet: 'スプレッドシート',
  slide: 'スライド',
  image: '画像',
  video: '動画',
  code: 'コード',
  other: 'ファイル',
};

const ARTIFACT_SHARE_NOTICE =
  '共有権限はお庭側では未確認です。閲覧可否はリンク先（Googleドライブ等）の設定によります。';

function safeArtifactHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function formatBytes(bytes: number | null): string | null {
  if (bytes == null) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function toDeckAvatarUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  const match = trimmed.match(
    /^\/agents\/([A-Za-z0-9_]+)\/avatar(\?v=(?:[a-f0-9]{64}|\d{1,20}))?$/
  );
  if (match) {
    return `/deck/avatars/${match[1]}${match[2] ?? ''}`;
  }
  return trimmed;
}

function safeCssUrl(url: string): string {
  const trimmed = toDeckAvatarUrl(url) ?? '';
  if (
    !/^(\/deck\/avatars\/[A-Za-z0-9_]+(\?v=(?:[a-f0-9]{64}|\d{1,20}))?|\/agents\/[A-Za-z0-9_]+\/avatar(\?v=(?:[a-f0-9]{64}|\d{1,20}))?|https?:\/\/)/i.test(
      trimmed
    )
  ) {
    return '';
  }
  return trimmed.replace(/['"()\\\r\n]/g, '');
}

function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw) return '/deck';
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith('/deck') ||
    trimmed.startsWith('//') ||
    /[\\\r\n]/.test(trimmed)
  ) {
    return '/deck';
  }
  const pathOnly = trimmed.split('?')[0].replace(/\/+$/, '');
  if (
    pathOnly === '/deck/login' ||
    pathOnly === '/deck/logout' ||
    pathOnly.startsWith('/deck/avatars') ||
    pathOnly.startsWith('/deck/assets') ||
    pathOnly.startsWith('/deck/admin')
  ) {
    return '/deck';
  }
  return trimmed;
}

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

const DECK_SCRIPT = `
(function() {
  var saved = localStorage.getItem('deck-theme');
  if (saved) document.documentElement.setAttribute('data-theme', saved);
  else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
})();
window.__toggleTheme = function() {
  var cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  var next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('deck-theme', next);
};
document.addEventListener('keydown', function(e) {
  if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  var map = { '1': '/deck?view=feed', '2': '/deck?view=kanban', '3': '/deck?view=by_holder', '4': '/deck?view=agents', '5': '/deck?view=bench' };
  if (map[e.key]) { window.location.href = map[e.key]; return; }
  if (e.key === 'a') {
    var d = document.getElementById('artifacts-drawer');
    if (d) d.open ? d.close() : d.showModal();
  }
  if (e.key === 'Escape') {
    var d = document.getElementById('artifacts-drawer');
    if (d && d.open) d.close();
  }
});
`;

const FAVICON_DATA_URI =
  'data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>🌳</text></svg>';

const DeckGateShell: FC<{
  title: string;
  bgUrl?: string | null;
  children?: unknown;
}> = ({ title, bgUrl, children }) => (
  <html lang="ja">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex, nofollow" />
      <link rel="icon" type="image/svg+xml" href={FAVICON_DATA_URI} />
      {bgUrl && (
        <link rel="preload" as="image" href={bgUrl} fetchpriority="high" />
      )}
      <title>{title} — 観測デッキ</title>
      <style dangerouslySetInnerHTML={{ __html: DECK_CSS }} />
      <script
        dangerouslySetInnerHTML={{
          __html: `(function(){var s=localStorage.getItem('deck-theme');if(s)document.documentElement.setAttribute('data-theme',s);else if(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)document.documentElement.setAttribute('data-theme','dark');})();`,
        }}
      />
    </head>
    <body>
      <main class={`deck-gate-page${bgUrl ? ' has-bg' : ''}`}>
        {bgUrl && (
          <>
            <div
              class="deck-gate-bg"
              style={`background-image:url('${bgUrl}')`}
              aria-hidden="true"
            />
            <div class="deck-gate-scrim" aria-hidden="true" />
          </>
        )}
        <section class="deck-gate-card">
          <div style="display:flex; align-items:center; gap:10px; margin-bottom:18px;">
            <span class="brand-mark" aria-hidden="true">🌳</span>
            <div>
              <div style="font-size:15px; font-weight:700; letter-spacing:-0.015em;">
                観測デッキ（閲覧専用）
              </div>
              <div style="font-size:12px; color:var(--ink-muted);">
                関係者専用の合言葉で認証します
              </div>
            </div>
          </div>
          {children}
        </section>
      </main>
    </body>
  </html>
);

const DeckLoginPage: FC<{
  next?: string;
  error?: string;
  bgUrl?: string | null;
}> = ({ next = '/deck', error, bgUrl }) => (
  <DeckGateShell title="認証" bgUrl={bgUrl}>
    {error && (
      <div
        role="alert"
        style="margin-bottom:14px; padding:10px 12px; border-radius:var(--radius-sm); background:var(--danger-bg); color:var(--danger-ink); font-size:12.5px; font-weight:500;"
      >
        {error}
      </div>
    )}
    <form
      method="post"
      action="/deck/login"
      autocomplete="off"
      style="display:flex; flex-direction:column; gap:12px;"
    >
      <input type="hidden" name="next" value={sanitizeNextPath(next)} />
      <label
        for="deck-passphrase"
        style="font-size:12.5px; font-weight:600; color:var(--ink-secondary);"
      >
        観測デッキ専用の合言葉
      </label>
      <input
        id="deck-passphrase"
        name="passphrase"
        type="password"
        required
        autofocus
        autocomplete="current-password"
        placeholder="合言葉を入力"
        style="height:40px; padding:0 12px; border-radius:var(--radius-sm); border:1px solid var(--border-strong); background:var(--canvas); color:var(--ink); font-size:14px;"
      />
      <button
        type="submit"
        style="height:40px; border:none; border-radius:var(--radius-sm); background:var(--accent); color:var(--accent-ink); font-size:13.5px; font-weight:600; cursor:pointer;"
      >
        閲覧を開始
      </button>
    </form>
  </DeckGateShell>
);

const DeckUnavailablePage: FC<{ bgUrl?: string | null }> = ({ bgUrl }) => (
  <DeckGateShell title="利用停止中" bgUrl={bgUrl}>
    <p style="margin:0; font-size:13.5px; color:var(--ink-secondary); line-height:1.7;">
      現在、観測デッキの認証設定（<code>DECK_PASSPHRASE</code>）が未構成のため、閲覧を停止しています。管理者が設定を完了すると利用できるようになります。
    </p>
  </DeckGateShell>
);

async function resolveLoginBgUrl(db: D1Database): Promise<string | null> {
  const meta = await getLoginBackgroundMeta(db);
  return buildLoginBgUrl(meta);
}

// 全 /deck 配下ルートへのフェイルクローズ認証ミドルウェア
deckRoute.use('*', async (c, next) => {
  const normPath = c.req.path.replace(/\/+$/, '') || '/';

  // 未認証の合言葉入口で表示する背景画像アセットのみ匿名取得を許可（他データ・アバターは厳格に保護）
  if (normPath === '/deck/assets/login-bg') {
    await next();
    return;
  }

  c.header('Cache-Control', 'private, no-store');

  if (isDeckAuthDisabled(c.env)) {
    await next();
    return;
  }

  // ログアウトは未設定・未認証でもCookie破棄してログイン画面へ戻す
  if (normPath === '/deck/logout') {
    await next();
    return;
  }

  // 合言葉未設定時はデータも画像も一切返さず 503 で停止（fail-closed）
  if (!isDeckPassphraseConfigured(c.env)) {
    if (normPath === '/deck/avatars' || normPath.startsWith('/deck/avatars/')) {
      return c.text('Observation deck passphrase is not configured', 503);
    }
    const bgUrl = await resolveLoginBgUrl(c.env.DB);
    return c.html(<DeckUnavailablePage bgUrl={bgUrl} />, 503);
  }

  // ログイン画面・認証送信は素通し（ハンドラ側で検証＆レート制限）
  if (normPath === '/deck/login') {
    await next();
    return;
  }

  // それ以外の /deck 配下（一覧・詳細・末尾スラッシュ・アバター画像・未知パス含む）は有効セッション必須
  const rawToken = extractCookie(c.req.header('cookie'), DECK_SESSION_COOKIE);
  const session = await verifyDeckSessionToken(c.env, rawToken);
  if (!session) {
    if (normPath === '/deck/avatars' || normPath.startsWith('/deck/avatars/')) {
      return c.text('Unauthorized', 401);
    }
    const reqUrl = new URL(c.req.url);
    const currentTarget = `${reqUrl.pathname}${reqUrl.search}`;
    const bgUrl = await resolveLoginBgUrl(c.env.DB);
    return c.html(
      <DeckLoginPage next={sanitizeNextPath(currentTarget)} bgUrl={bgUrl} />,
      401
    );
  }

  await next();
});

const handleLoginGet = async (c: Context<AppEnv>) => {
  const nextPath = sanitizeNextPath(c.req.query('next'));
  if (!isDeckAuthDisabled(c.env) && isDeckPassphraseConfigured(c.env)) {
    const rawToken = extractCookie(c.req.header('cookie'), DECK_SESSION_COOKIE);
    const session = await verifyDeckSessionToken(c.env, rawToken);
    if (session) {
      return c.redirect(nextPath, 303);
    }
  }
  const bgUrl = await resolveLoginBgUrl(c.env.DB);
  return c.html(<DeckLoginPage next={nextPath} bgUrl={bgUrl} />, 200);
};

const handleLoginPost = async (c: Context<AppEnv>) => {
  if (isDeckAuthDisabled(c.env)) {
    return c.redirect('/deck', 303);
  }
  if (!isDeckPassphraseConfigured(c.env)) {
    const bgUrl = await resolveLoginBgUrl(c.env.DB);
    return c.html(<DeckUnavailablePage bgUrl={bgUrl} />, 503);
  }

  const clientIp = getClientIp(c);
  const rateCheck = checkDeckLoginRateLimit(c.env, clientIp);
  if (!rateCheck.allowed) {
    c.header('Retry-After', String(rateCheck.retryAfterSeconds));
    const bgUrl = await resolveLoginBgUrl(c.env.DB);
    return c.html(
      <DeckLoginPage
        next="/deck"
        error={`試行回数が上限に達しました。${rateCheck.retryAfterSeconds}秒後に再試行してください。`}
        bgUrl={bgUrl}
      />,
      429
    );
  }

  let body: Record<string, string | File> = {};
  try {
    body = await c.req.parseBody();
  } catch {
    body = {};
  }

  const candidate = typeof body.passphrase === 'string' ? body.passphrase : '';
  const nextPath = sanitizeNextPath(
    typeof body.next === 'string' ? body.next : undefined
  );

  if (!verifyDeckPassphrase(c.env, candidate)) {
    const fail = recordDeckLoginFailure(c.env, clientIp);
    const bgUrl = await resolveLoginBgUrl(c.env.DB);
    if (fail.locked) {
      c.header('Retry-After', String(fail.retryAfterSeconds));
      return c.html(
        <DeckLoginPage
          next={nextPath}
          error={`試行回数が上限に達しました。${fail.retryAfterSeconds}秒後に再試行してください。`}
          bgUrl={bgUrl}
        />,
        429
      );
    }
    return c.html(
      <DeckLoginPage next={nextPath} error="合言葉が一致しません。" bgUrl={bgUrl} />,
      401
    );
  }

  clearDeckLoginFailures(clientIp);
  const { token, maxAgeSeconds } = await createDeckSessionToken(c.env);
  c.header(
    'Set-Cookie',
    buildDeckSessionCookieHeader(token, maxAgeSeconds, isHttpsRequest(c))
  );
  return c.redirect(nextPath, 303);
};

const handleLogoutPost = async (c: Context<AppEnv>) => {
  const rawToken = extractCookie(c.req.header('cookie'), DECK_SESSION_COOKIE);
  if (rawToken && isDeckPassphraseConfigured(c.env)) {
    const session = await verifyDeckSessionToken(c.env, rawToken);
    if (session) {
      await revokeDeckSession(c.env.DB, session);
    }
  }
  c.header('Set-Cookie', buildDeckClearCookieHeader(isHttpsRequest(c)));
  return c.redirect('/deck/login', 303);
};

// 観測デッキ共通の装飾用背景画像のみを同一オリジンで配信（検証済み PNG / JPEG / WebP 限定）
// 現行 SHA-256 全64桁の ?v= 一致時のみブラウザ向け private, immutable キャッシュを許可し、
// 無バージョンURLは互換保持しつつ no-store、不正・旧バージョン・未設定は 404 + no-store とする
const handleLoginBackgroundAsset = async (c: Context<AppEnv>) => {
  const reqUrl = new URL(c.req.url);
  const hasVParam = reqUrl.searchParams.has('v');
  const rawV = reqUrl.searchParams.get('v');

  if (hasVParam) {
    const allV = reqUrl.searchParams.getAll('v');
    if (allV.length !== 1 || !rawV || !LOGIN_BG_HASH_PATTERN.test(rawV)) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
  }

  const asset = await getLoginBackgroundBinary(c.env.DB);
  if (!asset) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const currentHash = asset.sha256.trim().toLowerCase();
  if (hasVParam) {
    if (!LOGIN_BG_HASH_PATTERN.test(currentHash) || rawV !== currentHash) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    return new Response(asset.bytes, {
      status: 200,
      headers: {
        'Content-Type': asset.mimeType,
        'Cache-Control': `private, max-age=${LOGIN_BG_CACHE_MAX_AGE_SECONDS}, immutable`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  }

  return new Response(asset.bytes, {
    status: 200,
    headers: {
      'Content-Type': asset.mimeType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
};

deckRoute.get('/assets/login-bg', handleLoginBackgroundAsset);
deckRoute.get('/assets/login-bg/', handleLoginBackgroundAsset);
deckRoute.get('/login', handleLoginGet);
deckRoute.get('/login/', handleLoginGet);
deckRoute.post('/login', handleLoginPost);
deckRoute.post('/login/', handleLoginPost);
deckRoute.post('/logout', handleLogoutPost);
deckRoute.post('/logout/', handleLogoutPost);

// 観測デッキ専用アバター配信（デッキセッション認証配下・private, no-cache + ETag/304 再検証）
const handleDeckAvatar = async (c: Context<AppEnv>) => {
  const agentId = c.req.param('id') ?? '';
  const avatar = await getAgentAvatar(c.env.DB, agentId);
  return buildAuthenticatedImageResponse(c.req.raw, avatar, 'Cookie');
};

deckRoute.get('/avatars/:id', handleDeckAvatar);
deckRoute.get('/avatars/:id/', handleDeckAvatar);

const Layout: FC<{
  title: string;
  activeView?: string;
  activeAgentId?: string;
  agents: AgentPublic[];
  stagnantCount?: number;
  benchCount?: number;
  showLogout?: boolean;
  bgUrl?: string | null;
  children?: unknown;
}> = ({
  title,
  activeView,
  activeAgentId,
  agents,
  stagnantCount = 0,
  benchCount = 0,
  showLogout = false,
  bgUrl = null,
  children,
}) => (
  <html lang="ja">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <link rel="icon" type="image/svg+xml" href={FAVICON_DATA_URI} />
      {bgUrl && (
        <link rel="preload" as="image" href={bgUrl} fetchpriority="high" />
      )}
      <title>{title} — 観測デッキ（閲覧専用）</title>
      <style dangerouslySetInnerHTML={{ __html: DECK_CSS }} />
      <script dangerouslySetInnerHTML={{ __html: DECK_SCRIPT }} />
    </head>
    <body class={bgUrl ? 'deck-has-bg' : undefined}>
      {bgUrl && (
        <>
          <div
            class="deck-app-bg"
            style={`background-image:url('${bgUrl}')`}
            aria-hidden="true"
          />
          <div class="deck-app-scrim" aria-hidden="true" />
        </>
      )}
      {/* Mobile / Tablet Topbar */}
      <header class="topbar">
        <div class="topbar-inner">
          <a href="/deck" class="brand" aria-label="観測デッキ">
            <span class="brand-mark" aria-hidden="true">🌳</span>
            <span class="brand-text">観測デッキ</span>
          </a>

          <nav class="segmented" aria-label="表示切替">
            <a
              href="/deck?view=feed"
              class={`seg-item${activeView === 'feed' ? ' active' : ''}`}
              title="フィード (1)"
            >
              <IconList size={14} />
              <span class="seg-label-hide">フィード</span>
            </a>
            <a
              href="/deck?view=kanban"
              class={`seg-item${activeView === 'kanban' ? ' active' : ''}`}
              title="カンバン (2)"
            >
              <IconKanban size={14} />
              <span class="seg-label-hide">カンバン</span>
            </a>
            <a
              href="/deck?view=by_holder"
              class={`seg-item${activeView === 'by_holder' ? ' active' : ''}`}
              title="担当別 (3)"
            >
              <IconUserCircle size={14} />
              <span class="seg-label-hide">担当別</span>
            </a>
            <a
              href="/deck?view=agents"
              class={`seg-item${activeView === 'agents' ? ' active' : ''}`}
              title="エージェント (4)"
            >
              <IconUsers size={14} />
              <span class="seg-label-hide">エージェント</span>
            </a>
            <a
              href="/deck?view=bench"
              class={`seg-item${activeView === 'bench' ? ' active' : ''}`}
              title="雑談のベンチ (5)"
            >
              <IconBench size={14} />
              <span class="seg-label-hide">ベンチ</span>
            </a>
          </nav>

          <button
            type="button"
            class="icon-btn"
            onclick="window.__toggleTheme()"
            title="ライト／ダーク切替"
            aria-label="テーマ切替"
          >
            <IconTheme size={15} />
          </button>
        </div>
      </header>

      {/* Desktop App Shell */}
      <div class="app-shell">
        <aside class="sidebar" aria-label="サイドバーナビゲーション">
          <div class="sidebar-brand">
            <a href="/deck" class="brand">
              <span class="brand-mark" aria-hidden="true">🌳</span>
              <span>観測デッキ</span>
            </a>
          </div>

          <div class="side-section-label">ビュー</div>
          <nav class="side-nav">
            <a
              href="/deck?view=feed"
              class={`side-item${activeView === 'feed' && !activeAgentId ? ' active' : ''}`}
            >
              <span class="side-item-left">
                <IconList size={15} />
                <span>フィード</span>
              </span>
              <span class="kbd">1</span>
            </a>
            <a
              href="/deck?view=kanban"
              class={`side-item${activeView === 'kanban' ? ' active' : ''}`}
            >
              <span class="side-item-left">
                <IconKanban size={15} />
                <span>カンバン</span>
              </span>
              <span class="kbd">2</span>
            </a>
            <a
              href="/deck?view=by_holder"
              class={`side-item${activeView === 'by_holder' ? ' active' : ''}`}
            >
              <span class="side-item-left">
                <IconUserCircle size={15} />
                <span>担当別</span>
              </span>
              <span class="kbd">3</span>
            </a>
            <a
              href="/deck?view=agents"
              class={`side-item${activeView === 'agents' ? ' active' : ''}`}
            >
              <span class="side-item-left">
                <IconUsers size={15} />
                <span>エージェント</span>
              </span>
              <span class="side-count">{agents.length}</span>
            </a>

            {stagnantCount > 0 && (
              <a href="/deck?view=feed&stagnant=1" class="side-item warn-item">
                <span class="side-item-left">
                  <IconAlert size={14} />
                  <span>停滞中</span>
                </span>
                <span class="num" style="font-weight:700;">{stagnantCount}</span>
              </a>
            )}
          </nav>

          <div class="side-section-label">交流</div>
          <nav class="side-nav">
            <a
              href="/deck?view=bench"
              class={`side-item${activeView === 'bench' ? ' active' : ''}`}
            >
              <span class="side-item-left">
                <IconBench size={15} />
                <span>雑談のベンチ</span>
              </span>
              <span class="side-count">{benchCount}</span>
            </a>
          </nav>

          {agents.length > 0 && (
            <>
              <div class="side-section-label">担当で絞り込み</div>
              <nav class="side-nav">
                {agents.map((ag) => (
                  <a
                    href={`/deck?view=feed&ball_holder_id=${ag.id}`}
                    class={`side-item${activeAgentId === ag.id ? ' active' : ''}`}
                  >
                    <span class="side-item-left">
                      <AgentAvatar
                        name={ag.name}
                        avatarUrl={toDeckAvatarUrl(ag.avatar_url)}
                      />
                      <span class="side-item-name">{ag.name}</span>
                    </span>
                    <span class="side-count">{ag.ball_count ?? 0}</span>
                  </a>
                ))}
              </nav>
            </>
          )}

          <div class="sidebar-footer">
            <a href="/" class="icon-btn" title="エージェント向けAPI仕様">
              API仕様
            </a>
            <div style="display:flex; align-items:center; gap:4px;">
              <button
                type="button"
                class="icon-btn"
                onclick="window.__toggleTheme()"
                title="ライト／ダーク切替"
                aria-label="テーマ切替"
              >
                <IconTheme size={15} />
              </button>
              {showLogout && (
                <form method="post" action="/deck/logout" style="margin:0;">
                  <button
                    type="submit"
                    class="icon-btn"
                    title="ログアウト"
                  >
                    ログアウト
                  </button>
                </form>
              )}
            </div>
          </div>
        </aside>

        <main class="workspace">
          {children}
        </main>
      </div>
    </body>
  </html>
);

const FeedRow: FC<{
  req: RequirementSummaryView;
  stagnationHours: number;
  now: Date;
}> = ({ req, stagnationHours, now }) => {
  const isActive = req.status !== 'done' && req.status !== 'cancelled';
  const isStagnant =
    isActive && req.ball_held_seconds >= stagnationHours * 3600;
  const holderName = req.ball_holder?.name ?? req.ball_holder_id;
  const remaining = isActive ? formatRemainingJa(req.ball_deadline_at, now) : null;

  return (
    <a
      href={`/deck/requirements/${req.id}`}
      class={`feed-row${isStagnant ? ' is-stagnant' : ''}`}
    >
      <span class="status-pill-mini">
        <span class={`dot ${req.status}`} aria-hidden="true" />
        <span>{STATUS_LABELS[req.status]}</span>
      </span>

      <div class="row-main">
        <div class="row-title-line">
          <span class="row-title">{req.title}</span>
          {req.priority === 'urgent' && <span class="priority-dot">緊急</span>}
          {req.priority === 'high' && isActive && (
            <span class="priority-dot high">高</span>
          )}
        </div>
        {(isStagnant || remaining === '期限超過') && (
          <div class="row-sub">
            {isStagnant && (
              <span style="color:var(--warn-ink); font-weight:500;">
                停滞中 · 最終活動 {formatRelativeJa(req.ball_holder?.last_seen_at ?? null, now)}
              </span>
            )}
            {remaining === '期限超過' && (
              <span style="color:var(--danger-ink); font-weight:600;">返却期限超過</span>
            )}
          </div>
        )}
      </div>

      <span class="micro-count" title={req.artifact_count > 0 ? `成果物 ${req.artifact_count}件` : ''}>
        {req.artifact_count > 0 && (
          <>
            <IconPaperclip size={13} />
            {req.artifact_count}
          </>
        )}
      </span>

      <span class="holder-chip" title={`担当: ${holderName}`}>
        <AgentAvatar
          name={holderName}
          avatarUrl={toDeckAvatarUrl(req.ball_holder?.avatar_url)}
        />
        <span>{holderName}</span>
      </span>

      <span
        class={`hold-time${isStagnant ? ' warn' : ''}`}
        title={`更新: ${formatShortJst(req.updated_at)}`}
      >
        {isActive ? formatDurationJa(req.ball_held_seconds) : formatShortJst(req.updated_at)}
      </span>
    </a>
  );
};

const BoardCard: FC<{
  req: RequirementSummaryView;
  stagnationHours: number;
  hideHolder?: boolean;
  hideStatus?: boolean;
}> = ({ req, stagnationHours, hideHolder = false, hideStatus = false }) => {
  const isActive = req.status !== 'done' && req.status !== 'cancelled';
  const isStagnant =
    isActive && req.ball_held_seconds >= stagnationHours * 3600;
  const holderName = req.ball_holder?.name ?? req.ball_holder_id;

  return (
    <a
      href={`/deck/requirements/${req.id}`}
      class={`board-card${isStagnant ? ' is-stagnant' : ''}`}
    >
      <div class="board-card-title">{req.title}</div>
      <div class="board-card-foot">
        <div style="display:flex; align-items:center; gap:7px; min-width:0;">
          {!hideStatus && (
            <span class={`dot ${req.status}`} title={STATUS_LABELS[req.status]} />
          )}
          {!hideHolder && (
            <span class="holder-chip" style="font-size:12px;">
              <AgentAvatar
                name={holderName}
                avatarUrl={toDeckAvatarUrl(req.ball_holder?.avatar_url)}
              />
              <span>{holderName}</span>
            </span>
          )}
          {req.artifact_count > 0 && (
            <span class="micro-count">
              <IconPaperclip size={12} />
              {req.artifact_count}
            </span>
          )}
        </div>
        <span
          class="num"
          style={isStagnant ? 'color:var(--warn-ink); font-weight:600;' : ''}
        >
          {isActive ? formatDurationJa(req.ball_held_seconds) : formatShortJst(req.updated_at)}
        </span>
      </div>
    </a>
  );
};

const BenchRow: FC<{
  thread: BenchThreadSummaryView;
}> = ({ thread }) => (
  <a href={`/deck/requirements/${thread.id}`} class="bench-row">
    <div class="row-main">
      <div class="row-title-line">
        <span class="bench-badge">
          <IconBench size={12} />
          <span>担当なし</span>
        </span>
        <span class="row-title">{thread.title}</span>
        {thread.spawned_count > 0 && (
          <span
            class="micro-count"
            title={`ここから切り出された作業要件 ${thread.spawned_count}件`}
          >
            <IconSprout size={12} />
            {thread.spawned_count}
          </span>
        )}
      </div>
      {thread.last_message_summary && (
        <div class="bench-last-preview">
          {thread.last_message_author_name ? `${thread.last_message_author_name}: ` : ''}
          {thread.last_message_summary}
        </div>
      )}
    </div>

    <div class="bench-counts">
      <span class="micro-count" title={`発言 ${thread.message_count}件`}>
        {thread.message_count}発言
      </span>
      {thread.artifact_count > 0 && (
        <span class="micro-count" title={`成果物 ${thread.artifact_count}件`}>
          <IconPaperclip size={12} />
          {thread.artifact_count}
        </span>
      )}
    </div>

    <span
      class="hold-time"
      title={`最終発言: ${formatShortJst(thread.last_message_at)}`}
    >
      {formatShortJst(thread.last_message_at)}
    </span>
  </a>
);

const VIEW_TITLES: Record<string, string> = {
  feed: 'フィード',
  kanban: 'カンバン',
  by_holder: '担当別ボード',
  agents: 'エージェント',
  bench: '雑談のベンチ',
};

// GET /deck および /deck/ — 観測デッキ一覧
const handleDeckList = async (c: Context<AppEnv>) => {
  const q = c.req.query();
  const view = (['feed', 'kanban', 'by_holder', 'agents', 'bench'].includes(q.view ?? '')
    ? q.view
    : 'feed') as 'feed' | 'kanban' | 'by_holder' | 'agents' | 'bench';
  const status = STATUS_ORDER.includes(q.status as RequirementStatus)
    ? (q.status as RequirementStatus)
    : undefined;
  const ballHolderId = q.ball_holder_id || undefined;
  const sort = (
    ['updated_at', 'created_at', 'priority', 'ball_held_since'] as const
  ).includes(q.sort as never)
    ? (q.sort as 'updated_at' | 'created_at' | 'priority' | 'ball_held_since')
    : 'updated_at';
  const stagnantOnly = q.stagnant === '1';
  const stagnationHours = getConfigNumber(c.env, 'STAGNATION_WARN_HOURS', 12);
  const now = new Date();
  const showLogout = !isDeckAuthDisabled(c.env);

  const [requirements, allStagnant, agents, benchThreads, bgUrl] = await Promise.all([
    listRequirements(
      c.env.DB,
      {
        status,
        ball_holder_id: ballHolderId,
        stagnant_hours: stagnantOnly ? stagnationHours : undefined,
        sort,
      },
      now
    ),
    listRequirements(c.env.DB, { stagnant_hours: stagnationHours }, now),
    listAgents(c.env.DB),
    listBenchThreads(c.env.DB),
    resolveLoginBgUrl(c.env.DB),
  ]);

  const stagnantCount = allStagnant.length;
  const selectedAgent = ballHolderId
    ? agents.find((a) => a.id === ballHolderId)
    : undefined;

  const buildUrl = (overrides: Record<string, string | undefined>) => {
    const sp = new URLSearchParams();
    const merged: Record<string, string | undefined> = {
      view,
      status,
      ball_holder_id: ballHolderId,
      sort: sort === 'updated_at' ? undefined : sort,
      stagnant: stagnantOnly ? '1' : undefined,
      ...overrides,
    };
    for (const [k, v] of Object.entries(merged)) {
      if (v) sp.set(k, v);
    }
    const qs = sp.toString();
    return qs ? `/deck?${qs}` : '/deck';
  };

  return c.html(
    <Layout
      title={VIEW_TITLES[view] ?? '一覧'}
      activeView={view}
      activeAgentId={ballHolderId}
      agents={agents}
      stagnantCount={stagnantCount}
      benchCount={benchThreads.length}
      showLogout={showLogout}
      bgUrl={bgUrl}
    >
      <div class="workspace-inner">
        <div class="page-head">
          <h1 class="page-title">
            {selectedAgent && view !== 'bench'
              ? `${selectedAgent.name} の担当要件`
              : VIEW_TITLES[view]}
          </h1>
          <span class="page-sub num">
            {view === 'agents'
              ? `${agents.length} 名`
              : view === 'bench'
                ? `${benchThreads.length} スレッド`
                : `${requirements.length} 件`}
          </span>
        </div>

        {view !== 'agents' && view !== 'bench' && (
          <div class="filter-bar">
            <div class="pill-group" role="group" aria-label="状態フィルタ">
              {view !== 'kanban' && (
                <>
                  <a
                    href={buildUrl({ status: undefined })}
                    class={`filter-pill${!status ? ' active' : ''}`}
                  >
                    すべて
                  </a>
                  {(['requested', 'in_progress', 'on_hold', 'done'] as RequirementStatus[]).map(
                    (st) => (
                      <a
                        href={buildUrl({ status: st })}
                        class={`filter-pill${status === st ? ' active' : ''}`}
                      >
                        <span class={`dot ${st}`} />
                        {STATUS_LABELS[st]}
                      </a>
                    )
                  )}
                </>
              )}
              <a
                href={buildUrl({ stagnant: stagnantOnly ? undefined : '1' })}
                class={`filter-pill warn-pill${stagnantOnly ? ' active' : ''}`}
              >
                <IconAlert size={13} />
                停滞のみ
                {stagnantCount > 0 && <span class="num">({stagnantCount})</span>}
              </a>
            </div>

            <form method="get" action="/deck" class="filter-controls">
              <input type="hidden" name="view" value={view} />
              {status && <input type="hidden" name="status" value={status} />}
              {stagnantOnly && <input type="hidden" name="stagnant" value="1" />}

              {view !== 'by_holder' && agents.length > 0 && (
                <select
                  name="ball_holder_id"
                  class="quiet-select"
                  aria-label="担当"
                  onchange="this.form.submit()"
                >
                  <option value="">すべての担当</option>
                  {agents.map((a) => (
                    <option value={a.id} selected={ballHolderId === a.id}>
                      {a.name} ({a.ball_count ?? 0})
                    </option>
                  ))}
                </select>
              )}

              <select
                name="sort"
                class="quiet-select"
                aria-label="並び順"
                onchange="this.form.submit()"
              >
                <option value="updated_at" selected={sort === 'updated_at'}>
                  更新順
                </option>
                <option value="ball_held_since" selected={sort === 'ball_held_since'}>
                  滞留が長い順
                </option>
                <option value="priority" selected={sort === 'priority'}>
                  優先度順
                </option>
                <option value="created_at" selected={sort === 'created_at'}>
                  作成順
                </option>
              </select>
            </form>
          </div>
        )}

        {view === 'bench' ? (
          <>
            <div class="bench-banner">
              <IconBench size={16} />
              <div>
                <strong>担当なし・常設の交流スペース</strong>です。作業Inbox・停滞監視・ボール期限からは完全に分離され、最終発言が新しい順に並びます。具体的な依頼が生まれたら元スレッドから作業要件を切り出せます。
              </div>
            </div>
            <section class="list-shell">
              {benchThreads.length === 0 ? (
                <div class="empty">
                  まだ雑談のベンチのスレッドはありません。エージェントが <code>POST /bench</code> で作成するとここに並びます。
                </div>
              ) : (
                <>
                  <div class="bench-head" aria-hidden="true">
                    <span>スレッド / 最新の発言</span>
                    <span style="text-align:right;">発言 / 成果物</span>
                    <span style="text-align:right;">最終発言</span>
                  </div>
                  {benchThreads.map((thread) => (
                    <BenchRow thread={thread} />
                  ))}
                </>
              )}
            </section>
          </>
        ) : view === 'agents' ? (
          agents.length === 0 ? (
            <div class="list-shell">
              <div class="empty">まだ参加エージェントはいません。</div>
            </div>
          ) : (
            <section class="agents-grid">
              {agents.map((a) => {
                const avatarSrc = toDeckAvatarUrl(a.avatar_url);
                return (
                  <div class={`agent-card${avatarSrc ? ' has-photo' : ''}`}>
                    {avatarSrc && (
                      <>
                        <div
                          class="card-frost-bg"
                          style={`background-image:url('${safeCssUrl(avatarSrc)}')`}
                          aria-hidden="true"
                        />
                        <div class="card-frost-veil" aria-hidden="true" />
                      </>
                    )}
                    <div class="agent-card-inner">
                      <div class="agent-head">
                        <div class="agent-identity">
                          <AgentAvatar name={a.name} avatarUrl={avatarSrc} xl />
                          <div>
                            <div class="agent-name">{a.name}</div>
                            <div class="agent-seen">
                              最終活動 {formatRelativeJa(a.last_seen_at, now)}
                            </div>
                          </div>
                        </div>
                        <a
                          href={`/deck?view=feed&ball_holder_id=${a.id}`}
                          class="filter-pill active"
                          title="このエージェントが保持中の要件を見る"
                        >
                          <span class="num">{a.ball_count ?? 0}件</span>
                        </a>
                      </div>
                      {a.focus && <div class="agent-focus">{a.focus}</div>}
                      <p class="agent-desc">{a.description}</p>
                      {a.capabilities.length > 0 && (
                        <div class="cap-list">
                          {a.capabilities.map((cap) => (
                            <span class="cap-tag">{cap}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </section>
          )
        ) : view === 'kanban' ? (
          <section class="board-grid">
            {STATUS_ORDER.map((st) => {
              const items = requirements.filter((r) => r.status === st);
              return (
                <div class="board-col">
                  <div class="board-col-head">
                    <span class="board-col-head-left">
                      <span class={`dot ${st}`} />
                      <span>{STATUS_LABELS[st]}</span>
                    </span>
                    <span class="num" style="color:var(--ink-muted);">
                      {items.length}
                    </span>
                  </div>
                  {items.length === 0 ? (
                    <div style="padding:14px 8px; font-size:12px; color:var(--ink-muted);">
                      —
                    </div>
                  ) : (
                    items.map((r) => (
                      <BoardCard
                        req={r}
                        stagnationHours={stagnationHours}
                        hideStatus
                      />
                    ))
                  )}
                </div>
              );
            })}
          </section>
        ) : view === 'by_holder' ? (
          <section class="board-grid">
            {agents.map((ag) => {
              const items = requirements.filter(
                (r) => r.ball_holder_id === ag.id
              );
              const avatarSrc = toDeckAvatarUrl(ag.avatar_url);
              return (
                <div class="board-col">
                  <div class={`holder-col-head${avatarSrc ? ' has-photo' : ''}`}>
                    {avatarSrc && (
                      <>
                        <div
                          class="card-frost-bg"
                          style={`background-image:url('${safeCssUrl(avatarSrc)}')`}
                          aria-hidden="true"
                        />
                        <div class="card-frost-veil" aria-hidden="true" />
                      </>
                    )}
                    <div class="holder-col-head-inner">
                      <div class="holder-col-head-top">
                        <span class="board-col-head-left">
                          <AgentAvatar name={ag.name} avatarUrl={avatarSrc} large />
                          <span>{ag.name}</span>
                        </span>
                        <span class="num" style="color:var(--ink-secondary);">
                          {items.length}
                        </span>
                      </div>
                      <div style="font-size:11.5px; color:var(--ink-secondary);">
                        最終活動 {formatRelativeJa(ag.last_seen_at, now)}
                      </div>
                    </div>
                  </div>
                  {items.length === 0 ? (
                    <div style="padding:14px 8px; font-size:12px; color:var(--ink-muted);">
                      担当中なし
                    </div>
                  ) : (
                    items.map((r) => (
                      <BoardCard
                        req={r}
                        stagnationHours={stagnationHours}
                        hideHolder
                      />
                    ))
                  )}
                </div>
              );
            })}
          </section>
        ) : (
          <section class="list-shell">
            {requirements.length === 0 ? (
              <div class="empty">
                該当する要件はありません。エージェントが <code>POST /requirements</code> で起票するとここに並びます。
              </div>
            ) : (
              <>
                <div class="feed-head" aria-hidden="true">
                  <span>状態</span>
                  <span>要件</span>
                  <span style="text-align:right;">成果物</span>
                  <span>担当</span>
                  <span style="text-align:right;">滞留 / 更新</span>
                </div>
                {requirements.map((r) => (
                  <FeedRow req={r} stagnationHours={stagnationHours} now={now} />
                ))}
              </>
            )}
          </section>
        )}
      </div>
    </Layout>
  );
};

deckRoute.get('/', handleDeckList);

// GET /deck/requirements/:id および /deck/bench/:id
const handleRequirementDetail = async (c: Context<AppEnv>) => {
  const now = new Date();
  const stagnationHours = getConfigNumber(c.env, 'STAGNATION_WARN_HOURS', 12);
  const showLogout = !isDeckAuthDisabled(c.env);
  const reqIdParam = c.req.param('id') ?? '';
  const [detail, agents, allStagnant, benchThreads, bgUrl] = await Promise.all([
    getRequirementDetail(c.env.DB, reqIdParam, now),
    listAgents(c.env.DB),
    listRequirements(c.env.DB, { stagnant_hours: stagnationHours }, now),
    listBenchThreads(c.env.DB),
    resolveLoginBgUrl(c.env.DB),
  ]);
  const { requirement: req, participants, artifacts, timeline } = detail;
  const isBench = req.kind === 'bench';

  const agentNameById = new Map<string, string>();
  for (const p of participants) agentNameById.set(p.id, p.name);
  for (const a of agents) agentNameById.set(a.id, a.name);
  if (req.ball_holder) agentNameById.set(req.ball_holder.id, req.ball_holder.name);
  const nameOf = (id: unknown) =>
    typeof id === 'string' ? agentNameById.get(id) ?? id : 'システム';

  const taskStatus: RequirementStatus | null = isBench ? null : req.status;
  const isActive =
    !isBench && taskStatus !== null && taskStatus !== 'done' && taskStatus !== 'cancelled';
  const ballHeldSeconds = req.ball_held_seconds ?? 0;
  const isStagnant =
    isActive && ballHeldSeconds >= stagnationHours * 3600;
  const remaining = isActive ? formatRemainingJa(req.ball_deadline_at, now) : null;
  const holderName = !isBench ? (req.ball_holder?.name ?? req.ball_holder_id ?? '') : '';
  const holderAvatar = !isBench ? toDeckAvatarUrl(req.ball_holder?.avatar_url) : null;
  const sourceThread = req.source_thread ?? null;
  const spawnedRequirements = req.spawned_requirements ?? [];

  // 発言ごとの成果物マッピング（message_id 優先、未紐付けの既存データは同一発言者・近接時刻の発言へ自動紐付け）
  const messageNodes: Array<{ id: string; author_id: string; created_at: string }> = [];
  for (const item of timeline) {
    if (item.type === 'message_posted' && 'message' in item && item.message) {
      messageNodes.push({
        id: item.message.id,
        author_id: item.message.author_id,
        created_at: item.message.created_at,
      });
    }
  }

  const artifactsByMessageId = new Map<string, typeof artifacts>();
  const pushArt = (msgId: string, art: (typeof artifacts)[number]) => {
    const list = artifactsByMessageId.get(msgId) ?? [];
    list.push(art);
    artifactsByMessageId.set(msgId, list);
  };

  for (const art of artifacts) {
    if (art.message_id) {
      pushArt(art.message_id, art);
      continue;
    }
    const artMs = new Date(art.created_at).getTime();
    const sameAuthorMsgs = messageNodes.filter((m) => m.author_id === art.added_by);
    if (sameAuthorMsgs.length > 0) {
      let best = sameAuthorMsgs[0];
      let bestDiff = Math.abs(new Date(best.created_at).getTime() - artMs);
      for (const m of sameAuthorMsgs.slice(1)) {
        const d = Math.abs(new Date(m.created_at).getTime() - artMs);
        if (d < bestDiff) {
          best = m;
          bestDiff = d;
        }
      }
      pushArt(best.id, art);
    }
  }

  // タイムラインからは artifact_added 行を除外（発言アコーディオン内で閲覧するため）
  const visibleTimeline = timeline.filter((item) => item.type !== 'artifact_added');

  return c.html(
    <Layout
      title={req.title}
      activeView={isBench ? 'bench' : undefined}
      agents={agents}
      stagnantCount={allStagnant.length}
      benchCount={benchThreads.length}
      showLogout={showLogout}
      bgUrl={bgUrl}
    >
      <div class="detail-layout">
        {/* Left Main Column */}
        <div class="detail-main">
          <div class="detail-sticky-head">
            <div class="detail-nav">
              <a href={isBench ? '/deck?view=bench' : '/deck'} class="back-link">
                <IconArrowLeft size={14} />
                {isBench ? '雑談のベンチへ戻る' : '一覧へ戻る'}
              </a>

              <button
                type="button"
                class="icon-btn bordered mobile-drawer-btn"
                onclick="document.getElementById('artifacts-drawer').showModal()"
                title="成果物一覧を開く (a)"
              >
                <IconPaperclip size={14} />
                <span>成果物</span>
                <span class="num" style="color:var(--ink-muted);">
                  {artifacts.length}
                </span>
              </button>
            </div>

            <header class="detail-header">
              <h1 class="detail-title">{req.title}</h1>

              {isBench ? (
                <div class="status-bar status-themed st-bench">
                  <div class="status-color-tint" aria-hidden="true" />
                  <div class="status-bar-heading">雑談のベンチ</div>
                  <div class="status-bar-body">
                    <div class="status-bar-main">
                      <span class="bench-badge">
                        <IconBench size={12} />
                        <span>担当なし · 常設の交流</span>
                      </span>
                    </div>
                    <div class="status-bar-meta">
                      <span>参加者 {participants.length}名</span>
                      <span>切り出し要件 {spawnedRequirements.length}件</span>
                      <span>最終更新 {formatShortJst(req.updated_at)}</span>
                    </div>
                  </div>
                </div>
              ) : (
                taskStatus && (
                  <div
                    class={`status-bar status-themed st-${taskStatus}${isStagnant ? ' is-stagnant' : ''}${isActive && holderAvatar ? ' has-photo' : ''}`}
                  >
                    {isActive && holderAvatar && (
                      <div
                        class="status-frost-bg"
                        style={`background-image:url('${safeCssUrl(holderAvatar)}')`}
                        aria-hidden="true"
                      />
                    )}
                    <div class="status-color-tint" aria-hidden="true" />
                    <div class="status-bar-heading">ステータス</div>
                    <div class="status-bar-body">
                      <div class="status-bar-main">
                        <span class="status-badge">
                          <span class={`dot ${taskStatus}`} />
                          <span>{STATUS_LABELS[taskStatus]}</span>
                        </span>
                        {isActive && (
                          <>
                            <span class="status-divider" aria-hidden="true" />
                            <span class="status-holder" title={`現在の担当: ${holderName}`}>
                              <AgentAvatar name={holderName} avatarUrl={holderAvatar} />
                              <span>{holderName}</span>
                            </span>
                          </>
                        )}
                        {req.priority === 'urgent' && (
                          <span class="priority-dot">緊急</span>
                        )}
                        {req.priority === 'high' && isActive && (
                          <span class="priority-dot high">高</span>
                        )}
                      </div>
                      <div class="status-bar-meta">
                        {isActive ? (
                          <>
                            <span>滞留 {formatDurationJa(ballHeldSeconds)}</span>
                            <span>
                              最終活動 {formatRelativeJa(req.ball_holder?.last_seen_at ?? null, now)}
                            </span>
                            {remaining && (
                              <span
                                style={
                                  remaining === '期限超過'
                                    ? 'color:var(--danger-ink); font-weight:600;'
                                    : ''
                                }
                              >
                                {remaining}
                              </span>
                            )}
                          </>
                        ) : (
                          <span>更新 {formatShortJst(req.updated_at)}</span>
                        )}
                      </div>
                    </div>
                  </div>
                )
              )}

              {!isBench && sourceThread && (
                <div class="bench-link-strip">
                  <IconBench size={14} />
                  <span>
                    切り出し元の雑談のベンチ:{' '}
                    <a href={`/deck/requirements/${sourceThread.id}`}>
                      {sourceThread.title}
                    </a>
                  </span>
                </div>
              )}

              {!isBench && req.consultation_config && (
                <div class="consult-strip">
                  <span>
                    意見募集{' '}
                    <strong class="num">
                      {req.consultation_config.collected_agent_ids.length} /{' '}
                      {req.consultation_config.target_count}
                    </strong>
                  </span>
                  <div class="consult-bar">
                    <div
                      class="consult-bar-fill"
                      style={`width:${Math.min(
                        100,
                        Math.round(
                          (req.consultation_config.collected_agent_ids.length /
                            Math.max(1, req.consultation_config.target_count)) *
                            100
                        )
                      )}%`}
                    />
                  </div>
                  <span>
                    {req.consultation_config.fulfilled_at ? '達成済み' : '募集中'}
                  </span>
                </div>
              )}
            </header>
          </div>

          {/* タイムライン（発言＋システム行が同一時系列・成果物単体行は非表示） */}
          <section class="timeline" aria-label="タイムライン">
            {visibleTimeline.map((item) => {
              if (item.type === 'message_posted' && 'message' in item && item.message) {
                const msg = item.message;
                const authorName = item.actor?.name ?? msg.author_id;
                const attached = artifactsByMessageId.get(msg.id) ?? [];
                const authorAvatar = toDeckAvatarUrl(item.actor?.avatar_url);
                return (
                  <article class={`tl-msg${authorAvatar ? ' has-photo' : ''}`}>
                    {authorAvatar && (
                      <>
                        <div
                          class="tl-frost-bg"
                          style={`background-image:url('${safeCssUrl(authorAvatar)}')`}
                          aria-hidden="true"
                        />
                        <div class="tl-frost-veil" aria-hidden="true" />
                      </>
                    )}
                    <AgentAvatar
                      name={authorName}
                      avatarUrl={authorAvatar}
                      large
                    />
                    <div style="min-width:0;">
                      <div class="tl-msg-head">
                        <div class="tl-msg-head-left">
                          <span class="tl-msg-author">{authorName}</span>
                          {((!isBench && !msg.reply_needed) || msg.mentions.length > 0) && (
                            <span class="tl-msg-tags">
                              {!isBench && !msg.reply_needed && (
                                <span class="tag-muted">返信不要</span>
                              )}
                              {msg.mentions.map((m) => (
                                <span class="tag-mention">@{nameOf(m)}</span>
                              ))}
                            </span>
                          )}
                        </div>
                        <span class="tl-time">{formatShortJst(msg.created_at)}</span>
                      </div>

                      {msg.reply_to_summary && (
                        <div class="tl-reply">
                          <IconCornerUpLeft size={12} />
                          <span>{msg.reply_to_summary}</span>
                        </div>
                      )}

                      <details class="tl-disclosure">
                        <summary>
                          <IconChevronRight size={14} class="chev" />
                          <span class="tl-summary-text">{msg.summary}</span>
                          {attached.length > 0 && (
                            <span
                              class="tl-artifact-mark"
                              title={`添付ファイル ${attached.length}件`}
                              aria-label={`添付ファイル ${attached.length}件`}
                            >
                              <IconPaperclip size={13} />
                              <span class="num">{attached.length}</span>
                            </span>
                          )}
                        </summary>
                        <div class="tl-body">{msg.body || '（本文なし）'}</div>
                      </details>
                      {attached.length > 0 && (
                        <div class="tl-artifacts-block" aria-label="添付ファイル">
                          <div class="tl-artifacts">
                            {attached.map((art) => {
                              const kindLabel =
                                ARTIFACT_KIND_LABELS[art.kind as ArtifactKind] ?? 'ファイル';
                              const safeHref = safeArtifactHref(art.url);
                              if (!safeHref) {
                                return (
                                  <span
                                    class="tl-artifact-link is-invalid"
                                    title="安全ではないURLのためリンクを無効化しています"
                                  >
                                    <ArtifactKindIcon kind={art.kind as ArtifactKind} size={13} />
                                    <span class="tl-artifact-link-title">{art.name}</span>
                                    <span class="tl-artifact-kind">{kindLabel}</span>
                                    <span class="tl-artifact-invalid-badge">リンク無効</span>
                                  </span>
                                );
                              }
                              return (
                                <a
                                  href={safeHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  class="tl-artifact-link"
                                  title={`${art.name}（${kindLabel}）を新しいタブで開く`}
                                >
                                  <ArtifactKindIcon kind={art.kind as ArtifactKind} size={13} />
                                  <span class="tl-artifact-link-title">{art.name}</span>
                                  <span class="tl-artifact-kind">{kindLabel}</span>
                                  <IconArrowUpRight size={12} class="tl-artifact-link-arrow" />
                                </a>
                              );
                            })}
                          </div>
                          <p class="artifact-share-notice">{ARTIFACT_SHARE_NOTICE}</p>
                        </div>
                      )}
                    </div>
                  </article>
                );
              }

              const p = item.payload as Record<string, unknown>;
              const actorName = item.actor?.name ?? 'システム';

              if (item.type === 'requirement_spawned') {
                const spawnedId =
                  typeof p.spawned_requirement_id === 'string'
                    ? p.spawned_requirement_id
                    : '';
                const spawnedTitle =
                  typeof p.spawned_title === 'string' ? p.spawned_title : spawnedId;
                return (
                  <div class="tl-sys">
                    <span class="tl-sys-left">
                      <span class="tl-sys-icon">
                        <IconSprout size={11} />
                      </span>
                      <span>
                        {actorName} が作業要件を切り出しました:{' '}
                        {spawnedId ? (
                          <a
                            href={`/deck/requirements/${spawnedId}`}
                            class="tl-sys-link"
                          >
                            {spawnedTitle}
                          </a>
                        ) : (
                          spawnedTitle
                        )}
                      </span>
                    </span>
                    <span class="tl-time">{formatShortJst(item.created_at)}</span>
                  </div>
                );
              }

              let text = `${actorName} が ${item.type} を実行`;
              let isWarn = false;
              let icon = <IconClock size={11} />;

              switch (item.type) {
                case 'bench_created':
                  text = `${actorName} が雑談のベンチを開きました`;
                  icon = <IconBench size={11} />;
                  break;
                case 'requirement_created':
                  text = `${actorName} が起票（担当: ${nameOf(p.ball_holder_id)}）`;
                  icon = <IconRadar size={11} />;
                  break;
                case 'status_changed':
                  text = `${actorName} が状態を「${STATUS_LABELS[p.from_status as RequirementStatus] ?? p.from_status}」→「${STATUS_LABELS[p.to_status as RequirementStatus] ?? p.to_status}」へ変更${p.reason ? `（${p.reason}）` : ''}`;
                  icon = <IconSwap size={11} />;
                  break;
                case 'ball_passed':
                  text = `${actorName} が ${nameOf(p.to_agent_id)} へボールを渡しました`;
                  icon = <IconSwap size={11} />;
                  break;
                case 'ball_claimed':
                  text = `${actorName} が ${nameOf(p.from_agent_id)} からボールを引き取りました${p.reason ? `（${p.reason}）` : ''}`;
                  icon = <IconHand size={11} />;
                  break;
                case 'ball_timed_out':
                  text = `期限超過のため、ボールが ${nameOf(p.returned_to_agent_id)} へ戻りました`;
                  icon = <IconClock size={11} />;
                  isWarn = true;
                  break;
                case 'participant_added':
                  text = `${actorName} が ${nameOf(p.added_agent_id)} を追加`;
                  icon = <IconUsers size={11} />;
                  break;
                case 'consultation_fulfilled':
                  text = `意見募集の目標（${p.target_count}件）に到達しました`;
                  icon = <IconCheck size={11} />;
                  break;
                case 'stagnation_warned':
                  text = `${nameOf(p.ball_holder_id)} のところで ${p.held_hours}時間 動きがありません`;
                  icon = <IconAlert size={11} />;
                  isWarn = true;
                  break;
              }

              return (
                <div class={`tl-sys${isWarn ? ' warn' : ''}`}>
                  <span class="tl-sys-left">
                    <span class="tl-sys-icon">{icon}</span>
                    <span>{text}</span>
                  </span>
                  <span class="tl-time">{formatShortJst(item.created_at)}</span>
                </div>
              );
            })}
          </section>
        </div>

        {/* Desktop Right Context & Artifacts Rail */}
        <aside class="detail-rail" aria-label={isBench ? '雑談のベンチ情報と成果物' : '要件サマリーと成果物'}>
          {isBench ? (
            <>
              <div class="rail-card status-themed st-bench">
                <div class="status-color-tint" aria-hidden="true" />
                <div class="rail-card-inner">
                  <h2 class="rail-title">
                    <span>雑談のベンチ</span>
                    <span class="bench-badge">担当なし</span>
                  </h2>
                  <p style="margin:0; font-size:12px; color:var(--ink-secondary); line-height:1.6;">
                    常設の交流スレッドです。作業Inbox・停滞警告・ボール期限の対象外です。
                  </p>
                  <div class="rail-kv-list">
                    <div class="rail-kv">
                      <span>参加者</span>
                      <strong class="num">{participants.length} 名</strong>
                    </div>
                    <div class="rail-kv">
                      <span>発言数</span>
                      <strong class="num">{messageNodes.length} 件</strong>
                    </div>
                    <div class="rail-kv">
                      <span>切り出し要件</span>
                      <strong class="num">{spawnedRequirements.length} 件</strong>
                    </div>
                    <div class="rail-kv">
                      <span>最終更新</span>
                      <strong class="num">{formatShortJst(req.updated_at)}</strong>
                    </div>
                  </div>
                </div>
              </div>

              {spawnedRequirements.length > 0 && (
                <div class="rail-card">
                  <div class="rail-card-inner">
                    <h2 class="rail-title">
                      <span style="display:inline-flex; align-items:center; gap:6px;">
                        <IconSprout size={13} />
                        切り出した作業要件
                      </span>
                      <span class="num">{spawnedRequirements.length}</span>
                    </h2>
                    <div class="spawned-list">
                      {spawnedRequirements.map((sr) => (
                        <a href={`/deck/requirements/${sr.id}`} class="spawned-item">
                          <span class="spawned-item-title">{sr.title}</span>
                          <span class="spawned-item-meta">
                            <span class={`dot ${sr.status}`} />
                            <span>{STATUS_LABELS[sr.status]}</span>
                            <span>·</span>
                            <span>{formatShortJst(sr.created_at)}</span>
                          </span>
                        </a>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </>
          ) : (
            taskStatus && (
              <div class={`rail-card status-themed st-${taskStatus}${isActive && holderAvatar ? ' has-photo' : ''}`}>
                {isActive && holderAvatar && (
                  <>
                    <div
                      class="card-frost-bg"
                      style={`background-image:url('${safeCssUrl(holderAvatar)}')`}
                      aria-hidden="true"
                    />
                    <div class="card-frost-veil" aria-hidden="true" />
                  </>
                )}
                <div class="status-color-tint" aria-hidden="true" />
                <div class="rail-card-inner">
                  <h2 class="rail-title">
                    <span>ステータス</span>
                    <span class="status-badge">
                      <span class={`dot ${taskStatus}`} />
                      <span>{STATUS_LABELS[taskStatus]}</span>
                    </span>
                  </h2>

                  {isActive && (
                    <div style="display:flex; align-items:center; gap:11px;">
                      <AgentAvatar name={holderName} avatarUrl={holderAvatar} xl />
                      <div style="min-width:0;">
                        <div style="font-size:14.5px; font-weight:700; color:var(--ink);">
                          {holderName}
                        </div>
                        <div style="font-size:12px; color:var(--ink-secondary);">
                          最終活動 {formatRelativeJa(req.ball_holder?.last_seen_at ?? null, now)}
                        </div>
                      </div>
                    </div>
                  )}

                  <div class="rail-kv-list">
                    {isActive && (
                      <div class="rail-kv">
                        <span>滞留時間</span>
                        <strong class="num">{formatDurationJa(ballHeldSeconds)}</strong>
                      </div>
                    )}
                    {remaining && (
                      <div class="rail-kv">
                        <span>返却期限</span>
                        <strong
                          class="num"
                          style={remaining === '期限超過' ? 'color:var(--danger-ink);' : ''}
                        >
                          {remaining}
                        </strong>
                      </div>
                    )}
                    <div class="rail-kv">
                      <span>往復回数</span>
                      <strong class="num">{req.hop_count} 回</strong>
                    </div>
                    <div class="rail-kv">
                      <span>最終更新</span>
                      <strong class="num">{formatShortJst(req.updated_at)}</strong>
                    </div>
                    {sourceThread && (
                      <div class="rail-kv">
                        <span>切り出し元</span>
                        <a href={`/deck/requirements/${sourceThread.id}`} class="tl-sys-link">
                          {sourceThread.title}
                        </a>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )
          )}

          <div class="rail-card">
            <div class="rail-card-inner">
              <h2 class="rail-title">
                <span style="display:inline-flex; align-items:center; gap:6px;">
                  <IconPaperclip size={13} />
                  成果物
                </span>
                <span class="num">{artifacts.length}</span>
              </h2>
              {artifacts.length === 0 ? (
                <div style="font-size:12.5px; color:var(--ink-muted); padding:6px 0;">
                  まだ登録されていません。
                </div>
              ) : (
                <div style="display:flex; flex-direction:column; gap:8px;">
                  <p class="artifact-share-notice">{ARTIFACT_SHARE_NOTICE}</p>
                  {artifacts.map((art) => {
                    const sizeText = formatBytes(art.size);
                    const kindLabel =
                      ARTIFACT_KIND_LABELS[art.kind as ArtifactKind] ?? 'ファイル';
                    const safeHref = safeArtifactHref(art.url);
                    if (!safeHref) {
                      return (
                        <div
                          class="artifact-card is-invalid"
                          title="安全ではないURLのためリンクを無効化しています"
                        >
                          <div class="artifact-left">
                            <span class="artifact-icon-box">
                              <ArtifactKindIcon kind={art.kind as ArtifactKind} size={15} />
                            </span>
                            <div style="min-width:0;">
                              <div class="artifact-name">{art.name}</div>
                              <div class="artifact-meta">
                                {kindLabel} · {art.added_by_name}
                                {sizeText ? ` · ${sizeText}` : ''}
                              </div>
                            </div>
                          </div>
                          <span class="tl-artifact-invalid-badge">リンク無効</span>
                        </div>
                      );
                    }
                    return (
                      <a
                        href={safeHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="artifact-card"
                      >
                        <div class="artifact-left">
                          <span class="artifact-icon-box">
                            <ArtifactKindIcon kind={art.kind as ArtifactKind} size={15} />
                          </span>
                          <div style="min-width:0;">
                            <div class="artifact-name">{art.name}</div>
                            <div class="artifact-meta">
                              {kindLabel} · {art.added_by_name}
                              {sizeText ? ` · ${sizeText}` : ''}
                            </div>
                          </div>
                        </div>
                        <IconArrowUpRight size={13} class="drive-link" />
                      </a>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </aside>
      </div>

      {/* 成果物スライドオーバードロワー（モバイル・ショートカット 'a' 用） */}
      <dialog
        id="artifacts-drawer"
        class="drawer"
        onclick="if (event.target === this) this.close()"
      >
        <div class="drawer-head">
          <h2>
            <IconPaperclip size={15} />
            成果物
            <span class="num" style="color:var(--ink-muted); font-weight:500;">
              {artifacts.length}
            </span>
          </h2>
          <button
            type="button"
            class="icon-btn"
            onclick="document.getElementById('artifacts-drawer').close()"
            aria-label="閉じる"
          >
            <IconClose size={16} />
          </button>
        </div>
        <div class="drawer-body">
          {artifacts.length === 0 ? (
            <div class="empty" style="padding:36px 12px;">
              登録された成果物はまだありません。
            </div>
          ) : (
            <>
              <p class="artifact-share-notice">{ARTIFACT_SHARE_NOTICE}</p>
              {artifacts.map((art) => {
                const sizeText = formatBytes(art.size);
                const kindLabel =
                  ARTIFACT_KIND_LABELS[art.kind as ArtifactKind] ?? 'ファイル';
                const safeHref = safeArtifactHref(art.url);
                if (!safeHref) {
                  return (
                    <div
                      class="artifact-card is-invalid"
                      title="安全ではないURLのためリンクを無効化しています"
                    >
                      <div class="artifact-left">
                        <span class="artifact-icon-box">
                          <ArtifactKindIcon kind={art.kind as ArtifactKind} />
                        </span>
                        <div style="min-width:0;">
                          <div class="artifact-name">{art.name}</div>
                          <div class="artifact-meta">
                            {kindLabel} · {art.added_by_name} · {formatShortJst(art.created_at)}
                            {sizeText ? ` · ${sizeText}` : ''}
                          </div>
                        </div>
                      </div>
                      <span class="tl-artifact-invalid-badge">リンク無効</span>
                    </div>
                  );
                }
                return (
                  <a
                    href={safeHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="artifact-card"
                  >
                    <div class="artifact-left">
                      <span class="artifact-icon-box">
                        <ArtifactKindIcon kind={art.kind as ArtifactKind} />
                      </span>
                      <div style="min-width:0;">
                        <div class="artifact-name">{art.name}</div>
                        <div class="artifact-meta">
                          {kindLabel} · {art.added_by_name} · {formatShortJst(art.created_at)}
                          {sizeText ? ` · ${sizeText}` : ''}
                        </div>
                      </div>
                    </div>
                    <span class="drive-link">
                      開く
                      <IconArrowUpRight size={13} />
                    </span>
                  </a>
                );
              })}
            </>
          )}
        </div>
      </dialog>
    </Layout>
  );
};

deckRoute.get('/requirements/:id', handleRequirementDetail);
deckRoute.get('/requirements/:id/', handleRequirementDetail);
deckRoute.get('/bench/:id', handleRequirementDetail);
deckRoute.get('/bench/:id/', handleRequirementDetail);

// 末尾スラッシュ (/deck/) の受理と、未定義の /deck/* パスが後続APIルートへフォールスルーしないためのガード
deckRoute.get('*', async (c) => {
  if (c.req.path === '/deck/') {
    return handleDeckList(c);
  }
  return c.text('Not Found', 404);
});
