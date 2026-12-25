/**
 * Observation Deck Design System ("Quiet Observatory v2 — Desktop-First Clarity")
 *
 * Design Principles:
 * 1. Desktop-First Spatial Clarity: 232px sticky sidebar + fluid main workspace on PC;
 *    2-column detail view with sticky context/artifacts rail on wide screens.
 * 2. High Legibility: Calibrated contrast ratios in Light & Dark modes, aligned feed columns,
 *    and crisp typographic hierarchy.
 * 3. Luminous Frosted Glass: Translucent blurred agent photography that gives immediate
 *    peripheral recognition without sacrificing text contrast.
 */
export const DECK_CSS = `
:root {
  /* Surface & Canvas (Warm Stone Light — calibrated contrast) */
  --canvas: #f6f6f4;
  --surface: #ffffff;
  --surface-subtle: #f0f0ed;
  --surface-hover: #f3f3f0;
  --surface-active: #e8e8e4;
  --border: #e3e3de;
  --border-strong: #ccccc6;

  /* Ink (Higher contrast for effortless scanning) */
  --ink: #141413;
  --ink-secondary: #3f3f3c;
  --ink-muted: #6c6c67;

  /* Accent & Semantic */
  --accent: #141413;
  --accent-ink: #ffffff;
  --link: #1d4ed8;

  --st-requested: #4f46e5;
  --st-in-progress: #059669;
  --st-on-hold: #d97706;
  --st-done: #6b7280;
  --st-cancelled: #e11d48;

  --warn-bg: #fffbeb;
  --warn-border: #fcd34d;
  --warn-ink: #92400e;
  --danger-bg: #fef2f2;
  --danger-ink: #b91c1c;

  /* Glass tokens */
  --glass-highlight: rgba(255, 255, 255, 0.72);
  --glass-chip-bg: rgba(255, 255, 255, 0.72);

  /* Elevation & Radius */
  --radius-sm: 7px;
  --radius-md: 11px;
  --radius-lg: 16px;
  --radius-pill: 999px;
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.045);
  --shadow-md: 0 4px 16px rgba(0, 0, 0, 0.06);
  --shadow-lg: 0 20px 50px rgba(0, 0, 0, 0.16);

  /* Typography */
  --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

  /* Motion */
  --ease: cubic-bezier(0.16, 1, 0.3, 1);
}

:root[data-theme="dark"] {
  --canvas: #0b0d10;
  --surface: #13161b;
  --surface-subtle: #1a1e25;
  --surface-hover: #1e232b;
  --surface-active: #252b36;
  --border: #252a34;
  --border-strong: #373f4e;

  --ink: #f5f6f8;
  --ink-secondary: #bcc3d0;
  --ink-muted: #8892a4;

  --accent: #f5f6f8;
  --accent-ink: #0b0d10;
  --link: #60a5fa;

  --st-requested: #818cf8;
  --st-in-progress: #34d399;
  --st-on-hold: #fbbf24;
  --st-done: #9ca3af;
  --st-cancelled: #fb7185;

  --warn-bg: rgba(245, 158, 11, 0.12);
  --warn-border: rgba(245, 158, 11, 0.4);
  --warn-ink: #fcd34d;
  --danger-bg: rgba(239, 68, 68, 0.14);
  --danger-ink: #fca5a5;

  --glass-highlight: rgba(255, 255, 255, 0.09);
  --glass-chip-bg: rgba(19, 22, 27, 0.62);

  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.35);
  --shadow-md: 0 8px 24px rgba(0, 0, 0, 0.35);
  --shadow-lg: 0 24px 60px rgba(0, 0, 0, 0.6);
}

*, *::before, *::after { box-sizing: border-box; }

html {
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: optimizeLegibility;
}

body {
  margin: 0;
  font-family: var(--font-sans);
  font-feature-settings: "palt" 1;
  background: var(--canvas);
  color: var(--ink);
  font-size: 14px;
  line-height: 1.62;
}

a { color: inherit; text-decoration: none; }
button { font: inherit; color: inherit; }

.num { font-variant-numeric: tabular-nums; }
.kbd {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--ink-muted);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 0 5px;
  line-height: 1.5;
  background: var(--surface);
}

/* ── Desktop App Shell (Left Sidebar + Main Workspace) ────────── */
.app-shell {
  min-height: 100vh;
  display: grid;
  grid-template-columns: 244px minmax(0, 1fr);
}

.sidebar {
  position: sticky;
  top: 0;
  height: 100vh;
  display: flex;
  flex-direction: column;
  padding: 18px 14px 16px;
  background: var(--surface);
  border-right: 1px solid var(--border);
  overflow-y: auto;
}

.sidebar-brand {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px 16px;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  font-weight: 700;
  font-size: 14.5px;
  letter-spacing: -0.015em;
}

.brand-mark {
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  font-size: 16px;
  line-height: 1;
  flex-shrink: 0;
}

.side-section-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--ink-muted);
  padding: 14px 10px 6px;
}

.side-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.side-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  font-size: 13.5px;
  font-weight: 500;
  color: var(--ink-secondary);
  transition: background 120ms var(--ease), color 120ms var(--ease);
}

.side-item:hover {
  background: var(--surface-hover);
  color: var(--ink);
}

.side-item.active {
  background: var(--surface-subtle);
  color: var(--ink);
  font-weight: 600;
}

.side-item-left {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.side-item-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.side-count {
  font-size: 11.5px;
  color: var(--ink-muted);
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--surface-subtle);
}

.side-item.active .side-count {
  background: var(--surface);
  color: var(--ink-secondary);
}

.side-item.warn-item {
  color: var(--warn-ink);
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  margin-top: 8px;
}

.sidebar-footer {
  margin-top: auto;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

/* Mobile Topbar (hidden on desktop) */
.topbar {
  display: none;
  position: sticky;
  top: 0;
  z-index: 30;
  background: color-mix(in srgb, var(--canvas) 86%, transparent);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border);
}

.topbar-inner {
  height: 54px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.segmented {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  gap: 2px;
}

.seg-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 7px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-secondary);
}

.seg-item.active {
  background: var(--surface);
  color: var(--ink);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms var(--ease), color 140ms var(--ease), border-color 140ms var(--ease);
}

.icon-btn:hover {
  background: var(--surface-hover);
  color: var(--ink);
}

.icon-btn.bordered {
  background: var(--surface);
  border-color: var(--border);
  box-shadow: var(--shadow-sm);
}

.icon-btn.bordered:hover {
  border-color: var(--border-strong);
}

/* ── Main Workspace Area ──────────────────────────────────────── */
.workspace {
  min-width: 0;
  padding: 28px 36px 72px;
}

.workspace-inner {
  max-width: 1320px;
  margin: 0 auto;
}

.page-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 18px;
}

.page-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.page-sub {
  font-size: 12.5px;
  color: var(--ink-muted);
}

/* ── Quiet Filter Bar ─────────────────────────────────────────── */
.filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}

.pill-group {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--radius-pill);
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-secondary);
  background: transparent;
  border: 1px solid transparent;
  transition: all 140ms var(--ease);
}

.filter-pill:hover {
  background: var(--surface-hover);
  color: var(--ink);
}

.filter-pill.active {
  background: var(--surface);
  color: var(--ink);
  border-color: var(--border-strong);
  box-shadow: var(--shadow-sm);
  font-weight: 600;
}

.filter-pill.warn-pill.active {
  background: var(--warn-bg);
  color: var(--warn-ink);
  border-color: var(--warn-border);
}

.filter-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.quiet-select {
  height: 32px;
  padding: 0 28px 0 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--ink-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%236c6c67' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 9px center;
}

.quiet-select:hover { border-color: var(--border-strong); color: var(--ink); }

/* ── Status Dot & Pill ────────────────────────────────────────── */
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  display: inline-block;
}
.dot.requested { background: var(--st-requested); }
.dot.in_progress { background: var(--st-in-progress); }
.dot.on_hold { background: var(--st-on-hold); }
.dot.done { background: var(--st-done); }
.dot.cancelled { background: var(--st-cancelled); }

.status-pill-mini {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-secondary);
  white-space: nowrap;
}

/* ── Agent Avatar ─────────────────────────────────────────────── */
.avatar {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  flex-shrink: 0;
  letter-spacing: -0.02em;
}
.avatar.lg { width: 34px; height: 34px; font-size: 13px; }
.avatar.xl { width: 52px; height: 52px; font-size: 17px; }
.avatar-img {
  display: block;
  object-fit: cover;
  object-position: center;
  background: var(--surface-subtle);
  border: 1px solid color-mix(in srgb, var(--ink) 14%, transparent);
}

/* ── Feed List (Desktop Aligned Columns) ──────────────────────── */
.list-shell {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  overflow: hidden;
  box-shadow: var(--shadow-sm);
}

.feed-head {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr) 56px 156px 96px;
  align-items: center;
  gap: 14px;
  padding: 10px 22px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-muted);
  background: var(--surface-subtle);
  border-bottom: 1px solid var(--border);
}

.feed-row {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr) 56px 156px 96px;
  align-items: center;
  gap: 14px;
  padding: 15px 22px;
  border-bottom: 1px solid var(--border);
  transition: background 120ms var(--ease);
  position: relative;
}

.feed-row:last-child { border-bottom: none; }
.feed-row:hover { background: var(--surface-hover); }

.feed-row.is-stagnant::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background: var(--st-on-hold);
}

.row-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.row-title-line {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.row-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  letter-spacing: -0.01em;
}

.row-sub {
  font-size: 12px;
  color: var(--ink-muted);
  display: flex;
  align-items: center;
  gap: 10px;
}

.holder-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink);
  min-width: 0;
}

.holder-chip span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hold-time {
  font-size: 12.5px;
  color: var(--ink-secondary);
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.hold-time.warn {
  color: var(--warn-ink);
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  padding: 2px 9px;
  border-radius: var(--radius-pill);
  font-weight: 600;
  justify-self: end;
}

.micro-count {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  font-size: 12.5px;
  color: var(--ink-muted);
  font-variant-numeric: tabular-nums;
}

.priority-dot {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--danger-bg);
  color: var(--danger-ink);
  flex-shrink: 0;
}

.priority-dot.high {
  background: var(--warn-bg);
  color: var(--warn-ink);
}

/* ── Board Columns (Kanban / By-Holder) ───────────────────────── */
.board-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(244px, 1fr));
  gap: 16px;
  align-items: start;
}

.board-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.board-col-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.board-col-head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.board-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sm);
  transition: transform 140ms var(--ease), border-color 140ms var(--ease), box-shadow 140ms var(--ease);
}

.board-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--shadow-md);
  transform: translateY(-1px);
}

.board-card.is-stagnant {
  border-left: 3px solid var(--st-on-hold);
}

.board-card-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--ink);
  line-height: 1.48;
}

.board-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--ink-muted);
}

/* ── Luminous Frosted-Glass Photo Layer (高透過すりガラス) ─────── */
.has-photo {
  box-shadow: var(--shadow-sm), inset 0 1px 0 var(--glass-highlight);
}

.card-frost-bg {
  position: absolute;
  inset: -22px;
  background-size: cover;
  background-position: center 25%;
  filter: blur(22px) saturate(1.45);
  opacity: 0.5;
  transform: scale(1.12);
  pointer-events: none;
  z-index: 0;
}

.card-frost-veil {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    155deg,
    color-mix(in srgb, var(--surface) 38%, transparent) 0%,
    color-mix(in srgb, var(--surface) 66%, transparent) 52%,
    color-mix(in srgb, var(--surface) 84%, transparent) 100%
  );
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  pointer-events: none;
  z-index: 0;
}

:root[data-theme="dark"] .card-frost-bg {
  opacity: 0.54;
  filter: blur(26px) saturate(1.38);
}

:root[data-theme="dark"] .card-frost-veil {
  background: linear-gradient(
    155deg,
    color-mix(in srgb, var(--surface) 44%, transparent) 0%,
    color-mix(in srgb, var(--surface) 70%, transparent) 54%,
    color-mix(in srgb, var(--surface) 86%, transparent) 100%
  );
}

/* ── By-Holder Column Header ──────────────────────────────────── */
.holder-col-head {
  position: relative;
  overflow: hidden;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-sm);
}

.holder-col-head-inner {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.holder-col-head-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 700;
  color: var(--ink);
}

/* ── Agents Grid ──────────────────────────────────────────────── */
.agents-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 16px;
}

.agent-card {
  position: relative;
  overflow: hidden;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 20px 22px;
  box-shadow: var(--shadow-sm);
  transition: border-color 160ms var(--ease), transform 160ms var(--ease), box-shadow 160ms var(--ease);
}

.agent-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--shadow-md);
  transform: translateY(-1px);
}

.agent-card-inner {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.agent-card.has-photo .avatar-img {
  box-shadow:
    0 0 0 3px color-mix(in srgb, var(--surface) 85%, transparent),
    0 8px 20px rgba(0, 0, 0, 0.16);
}

.agent-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.agent-identity {
  display: flex;
  align-items: center;
  gap: 13px;
}

.agent-name { font-size: 16px; font-weight: 700; letter-spacing: -0.015em; color: var(--ink); }
.agent-seen { font-size: 12px; color: var(--ink-secondary); }

.agent-focus {
  font-size: 13px;
  color: var(--ink);
  background: var(--glass-chip-bg);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border: 1px solid color-mix(in srgb, var(--border-strong) 65%, transparent);
  padding: 9px 12px;
  border-radius: var(--radius-sm);
}

.agent-desc {
  font-size: 13.5px;
  color: var(--ink-secondary);
  margin: 0;
  line-height: 1.65;
}

.cap-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cap-tag {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--ink-secondary);
  background: var(--glass-chip-bg);
  border: 1px solid color-mix(in srgb, var(--border-strong) 65%, transparent);
  padding: 2px 9px;
  border-radius: var(--radius-pill);
}

/* ── Detail Page (Desktop 2-Column Split) ─────────────────────── */
.detail-layout {
  max-width: 1160px;
  margin: 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 316px;
  gap: 28px;
  align-items: start;
}

.detail-main {
  min-width: 0;
}

.detail-rail {
  position: sticky;
  top: 28px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.detail-sticky-head {
  position: sticky;
  top: 0;
  z-index: 20;
  margin: -28px -12px 18px;
  padding: 28px 12px 14px;
  background: color-mix(in srgb, var(--canvas) 88%, transparent);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid color-mix(in srgb, var(--border) 75%, transparent);
}

.detail-nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.mobile-drawer-btn {
  display: none;
}

.back-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-secondary);
  padding: 5px 9px;
  margin-left: -9px;
  border-radius: var(--radius-sm);
  transition: background 120ms var(--ease), color 120ms var(--ease);
}

.back-link:hover {
  background: var(--surface-hover);
  color: var(--ink);
}

.detail-header {
  margin-bottom: 0;
}

.detail-title {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
  line-height: 1.3;
  letter-spacing: -0.025em;
}

/* Unified Requirement Status Bar (SP / Tablet only — PC uses right rail) */
.status-bar {
  position: relative;
  overflow: hidden;
  display: none;
  flex-direction: column;
  gap: 10px;
  padding: 13px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sm);
}

.status-bar.is-stagnant {
  background: var(--warn-bg);
  border-color: var(--warn-border);
}

.status-frost-bg {
  position: absolute;
  inset: -18px;
  background-size: cover;
  background-position: left center;
  filter: blur(20px) saturate(1.45);
  opacity: 0.44;
  mask-image: linear-gradient(90deg, rgba(0, 0, 0, 0.95) 0%, rgba(0, 0, 0, 0.45) 55%, transparent 95%);
  -webkit-mask-image: linear-gradient(90deg, rgba(0, 0, 0, 0.95) 0%, rgba(0, 0, 0, 0.45) 55%, transparent 95%);
  pointer-events: none;
  z-index: 0;
}

.status-bar-heading,
.status-bar-body,
.status-bar-main,
.status-bar-meta {
  position: relative;
  z-index: 1;
}

.status-bar-heading {
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--ink-muted);
}

.status-bar-body {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
}

.status-bar-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  background: var(--glass-chip-bg);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  border: 1px solid color-mix(in srgb, var(--border-strong) 70%, transparent);
}

.status-divider {
  width: 1px;
  height: 15px;
  background: var(--border-strong);
  flex-shrink: 0;
}

.status-holder {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink);
}

.status-bar-meta {
  display: flex;
  align-items: center;
  gap: 14px;
  font-size: 12.5px;
  color: var(--ink-secondary);
  font-variant-numeric: tabular-nums;
}

/* Status Color Tint Filter (SP Status Bar & PC Right Rail Status Card) */
.status-themed.st-requested { --status-tint: var(--st-requested); }
.status-themed.st-in_progress { --status-tint: var(--st-in-progress); }
.status-themed.st-on_hold { --status-tint: var(--st-on-hold); }
.status-themed.st-done { --status-tint: var(--st-done); }
.status-themed.st-cancelled { --status-tint: var(--st-cancelled); }

.status-themed {
  border-color: color-mix(in srgb, var(--status-tint) 22%, var(--border));
}

.status-color-tint {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    145deg,
    color-mix(in srgb, var(--status-tint) 12%, transparent) 0%,
    color-mix(in srgb, var(--status-tint) 5%, transparent) 55%,
    color-mix(in srgb, var(--status-tint) 1.5%, transparent) 100%
  );
  pointer-events: none;
  z-index: 0;
}

:root[data-theme="dark"] .status-color-tint {
  background: linear-gradient(
    145deg,
    color-mix(in srgb, var(--status-tint) 15%, transparent) 0%,
    color-mix(in srgb, var(--status-tint) 7%, transparent) 55%,
    color-mix(in srgb, var(--status-tint) 2%, transparent) 100%
  );
}

/* Right Rail Cards (Desktop) */
.rail-card {
  position: relative;
  overflow: hidden;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 16px 18px;
  box-shadow: var(--shadow-sm);
}

.rail-card-inner {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.rail-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--ink-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.rail-kv-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12.5px;
}

.rail-kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--ink-secondary);
}

.rail-kv strong {
  color: var(--ink);
  font-weight: 600;
}

.consult-strip {
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  background: var(--surface-subtle);
  border-radius: var(--radius-md);
  font-size: 12.5px;
  color: var(--ink-secondary);
}

.consult-bar {
  flex: 1;
  max-width: 180px;
  height: 5px;
  border-radius: var(--radius-pill);
  background: var(--border);
  overflow: hidden;
}

.consult-bar-fill {
  height: 100%;
  background: var(--st-in-progress);
  border-radius: var(--radius-pill);
}

/* ── Discord-style Quiet Timeline ─────────────────────────────── */
.timeline {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tl-msg {
  position: relative;
  overflow: hidden;
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr);
  gap: 14px;
  padding: 16px 18px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sm);
  transition: border-color 140ms var(--ease);
}

.tl-msg:hover { border-color: var(--border-strong); }

.tl-msg > *:not(.tl-frost-bg):not(.tl-frost-veil) {
  position: relative;
  z-index: 1;
}

.tl-frost-bg {
  position: absolute;
  inset: -24px;
  background-size: cover;
  background-position: left center;
  filter: blur(22px) saturate(1.45);
  opacity: 0.52;
  transform: scale(1.1);
  mask-image: linear-gradient(105deg, rgba(0, 0, 0, 0.98) 0%, rgba(0, 0, 0, 0.65) 52%, rgba(0, 0, 0, 0.32) 100%);
  -webkit-mask-image: linear-gradient(105deg, rgba(0, 0, 0, 0.98) 0%, rgba(0, 0, 0, 0.65) 52%, rgba(0, 0, 0, 0.32) 100%);
  pointer-events: none;
  z-index: 0;
}

.tl-frost-veil {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    145deg,
    color-mix(in srgb, var(--surface) 34%, transparent) 0%,
    color-mix(in srgb, var(--surface) 62%, transparent) 55%,
    color-mix(in srgb, var(--surface) 80%, transparent) 100%
  );
  backdrop-filter: blur(11px);
  -webkit-backdrop-filter: blur(11px);
  pointer-events: none;
  z-index: 0;
}

:root[data-theme="dark"] .tl-frost-bg {
  opacity: 0.56;
}

:root[data-theme="dark"] .tl-frost-veil {
  background: linear-gradient(
    145deg,
    color-mix(in srgb, var(--surface) 40%, transparent) 0%,
    color-mix(in srgb, var(--surface) 66%, transparent) 55%,
    color-mix(in srgb, var(--surface) 82%, transparent) 100%
  );
}

.tl-msg.has-photo .tl-body {
  background: var(--glass-chip-bg);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  border: 1px solid color-mix(in srgb, var(--border) 75%, transparent);
}

.tl-msg.has-photo .tl-artifact-link {
  background: var(--glass-chip-bg);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.tl-msg-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
}

.tl-msg-head-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
  flex: 1;
}

.tl-msg-author {
  font-size: 14px;
  font-weight: 700;
  color: var(--ink);
  min-width: 0;
  overflow-wrap: anywhere;
}

.tl-msg-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
  max-width: 100%;
}

.tag-muted {
  font-size: 11px;
  color: var(--ink-secondary);
  background: var(--surface-subtle);
  padding: 1px 7px;
  border-radius: 4px;
  white-space: nowrap;
  flex-shrink: 0;
}

.tag-mention {
  font-size: 12px;
  color: var(--link);
  font-weight: 600;
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tl-time {
  font-size: 12px;
  color: var(--ink-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
  line-height: 22px;
}

.tl-reply {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--ink-muted);
  margin-bottom: 7px;
  padding-left: 9px;
  border-left: 2px solid var(--border-strong);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

details.tl-disclosure summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  font-size: 14.5px;
  font-weight: 500;
  color: var(--ink);
  line-height: 1.55;
  user-select: none;
}

details.tl-disclosure summary::-webkit-details-marker { display: none; }

details.tl-disclosure .chev {
  margin-top: 4px;
  color: var(--ink-muted);
  transition: transform 160ms var(--ease);
  flex-shrink: 0;
}

details.tl-disclosure[open] .chev {
  transform: rotate(90deg);
  color: var(--ink);
}

.tl-summary-text {
  flex: 1;
  min-width: 0;
}

.tl-artifact-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  margin-top: 3px;
  margin-left: auto;
  padding-left: 8px;
  font-size: 11.5px;
  color: var(--ink-secondary);
  flex-shrink: 0;
}

.tl-body {
  margin-top: 12px;
  padding: 14px 16px;
  background: var(--surface-subtle);
  border-radius: var(--radius-sm);
  white-space: pre-wrap;
  font-size: 14px;
  line-height: 1.75;
  color: var(--ink);
}

.tl-artifacts-block {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tl-artifacts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.artifact-share-notice {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ink-muted);
}

.tl-artifact-link {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  padding: 7px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--canvas);
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 500;
  transition: border-color 140ms var(--ease), background 140ms var(--ease), color 140ms var(--ease);
}

.tl-artifact-link:hover {
  border-color: var(--border-strong);
  background: var(--surface-hover);
  color: var(--link);
}

.tl-artifact-link-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tl-artifact-kind {
  font-size: 11px;
  color: var(--ink-muted);
  background: var(--surface-subtle);
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
  flex-shrink: 0;
}

.tl-artifact-link.is-invalid,
.artifact-card.is-invalid {
  opacity: 0.78;
  cursor: default;
}

.tl-artifact-link.is-invalid:hover,
.artifact-card.is-invalid:hover {
  border-color: var(--border);
  background: var(--canvas);
  color: var(--ink);
}

.tl-artifact-invalid-badge {
  font-size: 11px;
  font-weight: 600;
  color: var(--danger-ink);
  background: var(--danger-bg);
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
  flex-shrink: 0;
}

.tl-artifact-link-arrow {
  color: var(--ink-muted);
  flex-shrink: 0;
}

.tl-artifact-link:hover .tl-artifact-link-arrow {
  color: var(--link);
}

/* System Timeline Line */
.tl-sys {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 14px 6px 26px;
  font-size: 12.5px;
  color: var(--ink-muted);
  position: relative;
}

.tl-sys::before {
  content: "";
  position: absolute;
  left: 33px;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--border);
  z-index: 0;
}

.tl-sys-left {
  display: flex;
  align-items: center;
  gap: 10px;
  position: relative;
  z-index: 1;
}

.tl-sys-icon {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--canvas);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  color: var(--ink-muted);
  flex-shrink: 0;
}

.tl-sys.warn .tl-sys-left { color: var(--warn-ink); font-weight: 500; }
.tl-sys.warn .tl-sys-icon {
  background: var(--warn-bg);
  border-color: var(--warn-border);
  color: var(--warn-ink);
}

/* ── Artifact Slide-Over Drawer (Mobile / Shortcut 'a') ───────── */
dialog.drawer {
  margin: 0 0 0 auto;
  padding: 0;
  width: min(440px, 100vw);
  height: 100vh;
  max-height: 100vh;
  border: none;
  border-left: 1px solid var(--border);
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--shadow-lg);
}

dialog.drawer::backdrop {
  background: rgba(0, 0, 0, 0.36);
  backdrop-filter: blur(2px);
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px 20px;
  border-bottom: 1px solid var(--border);
}

.drawer-head h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}

.drawer-body {
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.artifact-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--canvas);
  transition: border-color 140ms var(--ease), background 140ms var(--ease);
}

.artifact-card:hover {
  border-color: var(--border-strong);
  background: var(--surface-hover);
}

.artifact-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.artifact-icon-box {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  color: var(--ink-secondary);
  flex-shrink: 0;
}

.artifact-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.artifact-meta {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.drive-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 12px;
  font-weight: 600;
  color: var(--link);
  flex-shrink: 0;
}

/* ── Empty State ──────────────────────────────────────────────── */
.empty {
  padding: 56px 24px;
  text-align: center;
  color: var(--ink-muted);
  font-size: 13.5px;
}

.empty code {
  font-family: var(--font-mono);
  font-size: 12px;
  background: var(--surface-subtle);
  padding: 2px 6px;
  border-radius: 4px;
}

/* ── Responsive Breakpoints ───────────────────────────────────── */
@media (max-width: 1180px) {
  .detail-layout {
    grid-template-columns: minmax(0, 1fr);
    max-width: 780px;
  }
  .detail-rail {
    display: none;
  }
  .detail-title {
    margin-bottom: 12px;
  }
  .status-bar {
    display: flex;
  }
  .mobile-drawer-btn {
    display: inline-flex;
  }
}

@media (max-width: 1024px) {
  .app-shell {
    grid-template-columns: minmax(0, 1fr);
  }
  .sidebar {
    display: none;
  }
  .topbar {
    display: block;
  }
  .workspace {
    padding: 22px 20px 64px;
  }
  .detail-sticky-head {
    top: 55px;
    margin: -22px -20px 16px;
    padding: 14px 20px 14px;
  }
}

@media (max-width: 760px) {
  .seg-label-hide,
  .topbar .brand-text { display: none; }
  .topbar-inner {
    height: 50px;
    padding: 0;
    gap: 0;
  }
  .detail-sticky-head {
    top: 51px;
    margin: -16px -14px 14px;
    padding: 10px 14px 12px;
  }
  .detail-nav {
    margin-bottom: 8px;
  }
  .detail-title {
    font-size: 19px;
    margin-bottom: 10px;
  }
  .status-bar {
    padding: 10px 12px;
    gap: 6px;
  }
  .topbar .brand {
    width: 50px;
    height: 50px;
    padding: 0;
    justify-content: center;
    flex-shrink: 0;
  }
  .topbar .brand-mark {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    font-size: 22px;
    line-height: 1;
  }
  .segmented {
    flex: 1;
    height: 100%;
    padding: 0;
    gap: 4px;
    justify-content: center;
    background: transparent;
    border: none;
    border-radius: 0;
  }
  .seg-item {
    flex: 0 0 50px;
    width: 50px;
    height: 50px;
    aspect-ratio: 1 / 1;
    justify-content: center;
    padding: 0;
    border-radius: 0;
    position: relative;
  }
  .seg-item svg {
    width: 18px;
    height: 18px;
  }
  .seg-item.active {
    background: transparent;
    box-shadow: none;
    color: var(--ink);
  }
  .seg-item.active::after {
    content: "";
    position: absolute;
    left: 10px;
    right: 10px;
    bottom: 0;
    height: 2px;
    border-radius: 2px 2px 0 0;
    background: var(--ink);
  }
  .topbar .icon-btn {
    width: 50px;
    height: 50px;
    padding: 0;
    border-radius: 0;
    border: none;
    flex-shrink: 0;
  }
  .topbar .icon-btn svg {
    width: 18px;
    height: 18px;
  }
  .workspace { padding: 16px 14px 56px; }
  .feed-head { display: none; }
  .feed-row {
    grid-template-columns: auto minmax(0, 1fr);
    gap: 8px 12px;
    padding: 14px 14px;
  }
  .feed-row .status-pill-mini span:last-child { display: none; }
  .feed-row .micro-count { display: none; }
  .feed-row .holder-chip { grid-column: 2; }
  .feed-row .hold-time {
    grid-column: 2;
    text-align: left;
    justify-self: start;
  }
}

/* ── Login Gate Background & Readability ──────────────────────── */
.deck-gate-page {
  position: relative;
  min-height: 100vh;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 24px;
  overflow: hidden;
  background: var(--canvas);
}

.deck-gate-bg {
  position: fixed;
  inset: 0;
  background-size: cover;
  background-position: center center;
  background-repeat: no-repeat;
  z-index: 0;
}

.deck-gate-scrim {
  position: fixed;
  inset: 0;
  background: radial-gradient(
    circle at center,
    rgba(20, 20, 19, 0.24) 0%,
    rgba(20, 20, 19, 0.56) 100%
  );
  z-index: 1;
  pointer-events: none;
}

:root[data-theme="dark"] .deck-gate-scrim {
  background: radial-gradient(
    circle at center,
    rgba(11, 13, 16, 0.42) 0%,
    rgba(11, 13, 16, 0.72) 100%
  );
}

.deck-gate-card {
  position: relative;
  z-index: 2;
  width: 100%;
  max-width: 392px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 28px 26px;
  box-shadow: var(--shadow-md);
}

.deck-gate-page.has-bg .deck-gate-card {
  background: color-mix(in srgb, var(--surface) 88%, transparent);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border-color: color-mix(in srgb, var(--border-strong) 80%, transparent);
  box-shadow: var(--shadow-lg);
}

@media (max-width: 640px) {
  .deck-gate-page {
    padding: 16px;
  }
  .deck-gate-card {
    padding: 22px 18px;
  }
}

/* ── Authenticated Observation Deck Background & Readability ──── */
body.deck-has-bg {
  background: var(--canvas);
}

.deck-app-bg {
  position: fixed;
  inset: 0;
  background-size: cover;
  background-position: center center;
  background-repeat: no-repeat;
  z-index: 0;
  pointer-events: none;
}

.deck-app-scrim {
  position: fixed;
  inset: 0;
  background: linear-gradient(
    180deg,
    rgba(246, 246, 244, 0.36) 0%,
    rgba(246, 246, 244, 0.24) 48%,
    rgba(246, 246, 244, 0.44) 100%
  );
  z-index: 0;
  pointer-events: none;
}

:root[data-theme="dark"] .deck-app-scrim {
  background: linear-gradient(
    180deg,
    rgba(11, 13, 16, 0.56) 0%,
    rgba(11, 13, 16, 0.46) 48%,
    rgba(11, 13, 16, 0.66) 100%
  );
}

body.deck-has-bg .app-shell {
  position: relative;
  z-index: 1;
}

body.deck-has-bg .topbar {
  background: color-mix(in srgb, var(--surface) 84%, transparent);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border-bottom-color: color-mix(in srgb, var(--border-strong) 72%, transparent);
}

body.deck-has-bg .sidebar {
  background: color-mix(in srgb, var(--surface) 82%, transparent);
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
  border-right-color: color-mix(in srgb, var(--border-strong) 70%, transparent);
}

body.deck-has-bg .page-head {
  padding: 12px 18px;
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--surface) 78%, transparent);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid color-mix(in srgb, var(--border-strong) 65%, transparent);
  box-shadow: var(--shadow-sm);
}

body.deck-has-bg .filter-pill {
  background: color-mix(in srgb, var(--surface) 74%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-color: color-mix(in srgb, var(--border) 72%, transparent);
}

body.deck-has-bg .filter-pill:hover {
  background: color-mix(in srgb, var(--surface) 90%, transparent);
}

body.deck-has-bg .filter-pill.active {
  background: color-mix(in srgb, var(--surface) 94%, transparent);
  border-color: var(--border-strong);
}

body.deck-has-bg .quiet-select {
  background-color: color-mix(in srgb, var(--surface) 86%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-color: color-mix(in srgb, var(--border-strong) 72%, transparent);
}

body.deck-has-bg .list-shell,
body.deck-has-bg .board-card,
body.deck-has-bg .holder-col-head,
body.deck-has-bg .agent-card,
body.deck-has-bg .rail-card,
body.deck-has-bg .tl-msg,
body.deck-has-bg .status-bar,
body.deck-has-bg .empty {
  background: color-mix(in srgb, var(--surface) 86%, transparent);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-color: color-mix(in srgb, var(--border-strong) 72%, transparent);
  box-shadow: var(--shadow-md);
}

body.deck-has-bg .empty {
  border: 1px solid color-mix(in srgb, var(--border-strong) 72%, transparent);
  border-radius: var(--radius-lg);
}

body.deck-has-bg .feed-head {
  background: color-mix(in srgb, var(--surface-subtle) 82%, transparent);
}

body.deck-has-bg .feed-row:hover {
  background: color-mix(in srgb, var(--surface-hover) 82%, transparent);
}

body.deck-has-bg .board-col-head {
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--surface) 76%, transparent);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid color-mix(in srgb, var(--border) 68%, transparent);
}

body.deck-has-bg .detail-sticky-head {
  background: color-mix(in srgb, var(--surface) 84%, transparent);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1px solid color-mix(in srgb, var(--border-strong) 70%, transparent);
  border-radius: var(--radius-md);
  margin: 0 0 18px;
  padding: 16px 18px 14px;
  box-shadow: var(--shadow-sm);
}

body.deck-has-bg .tl-body {
  background: color-mix(in srgb, var(--surface-subtle) 90%, transparent);
}

body.deck-has-bg .tl-sys {
  background: color-mix(in srgb, var(--surface) 74%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-radius: var(--radius-sm);
}

body.deck-has-bg .tl-sys::before {
  background: color-mix(in srgb, var(--border-strong) 75%, transparent);
}

:root[data-theme="dark"] body.deck-has-bg .list-shell,
:root[data-theme="dark"] body.deck-has-bg .board-card,
:root[data-theme="dark"] body.deck-has-bg .holder-col-head,
:root[data-theme="dark"] body.deck-has-bg .agent-card,
:root[data-theme="dark"] body.deck-has-bg .rail-card,
:root[data-theme="dark"] body.deck-has-bg .tl-msg,
:root[data-theme="dark"] body.deck-has-bg .status-bar {
  background: color-mix(in srgb, var(--surface) 84%, transparent);
}

@media (max-width: 1024px) {
  body.deck-has-bg .detail-sticky-head {
    top: 62px;
    margin: 0 0 16px;
    padding: 14px 16px 12px;
  }
}

@media (max-width: 760px) {
  body.deck-has-bg .page-head {
    padding: 10px 14px;
  }
  body.deck-has-bg .detail-sticky-head {
    top: 58px;
    margin: 0 0 14px;
    padding: 12px 14px;
  }
}

/* ── Admin Settings UI (/deck/admin/*) ────────────────────────── */
.admin-shell {
  min-height: 100vh;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 24px;
}

.admin-shell.is-wide {
  display: block;
  padding: 28px 20px 64px;
}

.admin-container {
  max-width: 920px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.admin-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}

.admin-topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.admin-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 22px 24px;
  box-shadow: var(--shadow-sm);
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.admin-narrow {
  width: 100%;
  max-width: 400px;
}

.admin-head-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 4px;
}

.admin-h1 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  letter-spacing: -0.015em;
}

.admin-h2 {
  margin: 0;
  font-size: 14.5px;
  font-weight: 700;
}

.admin-sub {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--ink-muted);
}

.admin-help {
  margin: 0;
  font-size: 13px;
  color: var(--ink-secondary);
  line-height: 1.65;
}

.admin-footnote {
  margin: 0;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.admin-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.admin-input {
  height: 40px;
  padding: 0 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--canvas);
  color: var(--ink);
  font-size: 14px;
}

.admin-file-input {
  padding: 10px;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border-strong);
  background: var(--canvas);
  color: var(--ink);
  font-size: 13px;
}

.admin-btn-primary {
  height: 40px;
  padding: 0 18px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: var(--accent-ink);
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
}

.admin-btn-secondary {
  height: 38px;
  padding: 0 16px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.admin-btn-secondary:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.admin-alert {
  padding: 11px 14px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 500;
}

.admin-alert.is-danger {
  background: var(--danger-bg);
  color: var(--danger-ink);
}

.admin-alert.is-ok {
  background: color-mix(in srgb, var(--st-in-progress) 14%, var(--surface));
  color: var(--ink);
  border: 1px solid color-mix(in srgb, var(--st-in-progress) 40%, var(--border));
}

.admin-alert.is-warn {
  background: var(--warn-bg);
  color: var(--warn-ink);
  border: 1px solid var(--warn-border);
}

.admin-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.admin-status-pill {
  font-size: 12px;
  font-weight: 600;
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  background: var(--surface-subtle);
  color: var(--ink-secondary);
  border: 1px solid var(--border);
}

.admin-status-pill.is-custom {
  background: color-mix(in srgb, var(--st-in-progress) 14%, var(--surface));
  border-color: color-mix(in srgb, var(--st-in-progress) 40%, var(--border));
  color: var(--ink);
}

.admin-meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  margin: 0;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--canvas);
  border: 1px solid var(--border);
}

.admin-meta-grid dt {
  font-size: 11px;
  color: var(--ink-muted);
}

.admin-meta-grid dd {
  margin: 2px 0 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}

.admin-preview-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.8fr) minmax(180px, 0.9fr);
  gap: 16px;
  align-items: start;
}

.admin-preview-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-muted);
  margin-bottom: 6px;
}

.admin-preview-stage {
  position: relative;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  overflow: hidden;
  background: var(--canvas);
  display: grid;
  place-items: center;
  padding: 16px;
}

.admin-preview-stage.is-pc {
  aspect-ratio: 16 / 10;
}

.admin-preview-stage.is-sp {
  aspect-ratio: 9 / 16;
  max-width: 240px;
}

.admin-preview-bg {
  position: absolute;
  inset: 0;
  background-size: cover;
  background-position: center center;
  background-repeat: no-repeat;
  z-index: 0;
}

.admin-preview-stage .deck-gate-scrim {
  position: absolute;
  opacity: 0;
}

.admin-preview-stage.has-bg .deck-gate-scrim {
  opacity: 1;
}

.admin-preview-mini-card {
  position: relative;
  z-index: 2;
  width: 100%;
  max-width: 196px;
  padding: 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--surface) 90%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-md);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.admin-preview-mini-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--ink);
}

.admin-preview-mini-input {
  height: 22px;
  border-radius: 5px;
  border: 1px solid var(--border-strong);
  background: var(--canvas);
}

.admin-preview-mini-btn {
  height: 22px;
  border-radius: 5px;
  background: var(--accent);
  color: var(--accent-ink);
  font-size: 10px;
  font-weight: 600;
  display: grid;
  place-items: center;
}

@media (max-width: 720px) {
  .admin-preview-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .admin-preview-stage.is-sp {
    max-width: 220px;
  }
}

/* ── Chat Bench (雑談のベンチ) ────────────────────────────────── */
:root {
  --bench-accent: #2f7d5b;
  --bench-bg: rgba(47, 125, 91, 0.11);
  --bench-border: rgba(47, 125, 91, 0.34);
  --bench-ink: #1e5b41;
}

:root[data-theme="dark"] {
  --bench-accent: #52c493;
  --bench-bg: rgba(82, 196, 147, 0.15);
  --bench-border: rgba(82, 196, 147, 0.38);
  --bench-ink: #8ce3bd;
}

.bench-banner {
  margin-bottom: 14px;
  padding: 12px 16px;
  border-radius: var(--radius-md);
  background: var(--bench-bg);
  border: 1px solid var(--bench-border);
  color: var(--bench-ink);
  font-size: 13px;
  line-height: 1.6;
  display: flex;
  align-items: center;
  gap: 10px;
}

body.deck-has-bg .bench-banner {
  background: color-mix(in srgb, var(--surface) 82%, var(--bench-accent) 18%);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}

.bench-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--bench-ink);
  background: var(--bench-bg);
  border: 1px solid var(--bench-border);
  padding: 2px 10px;
  border-radius: var(--radius-pill);
  white-space: nowrap;
}

.bench-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 96px 128px;
  align-items: center;
  gap: 14px;
  padding: 10px 22px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-muted);
  background: var(--surface-subtle);
  border-bottom: 1px solid var(--border);
}

.bench-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 96px 128px;
  align-items: center;
  gap: 14px;
  padding: 15px 22px;
  border-bottom: 1px solid var(--border);
  transition: background 120ms var(--ease);
}

.bench-row:last-child { border-bottom: none; }
.bench-row:hover { background: var(--surface-hover); }

body.deck-has-bg .bench-head {
  background: color-mix(in srgb, var(--surface-subtle) 82%, transparent);
}

body.deck-has-bg .bench-row:hover {
  background: color-mix(in srgb, var(--surface-hover) 82%, transparent);
}

.bench-last-preview {
  font-size: 12.5px;
  color: var(--ink-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bench-counts {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  font-size: 12.5px;
  color: var(--ink-muted);
  font-variant-numeric: tabular-nums;
}

.bench-link-strip {
  margin-top: 10px;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  background: var(--bench-bg);
  border: 1px solid var(--bench-border);
  font-size: 12.5px;
  color: var(--bench-ink);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.bench-link-strip a,
.tl-sys-link {
  color: var(--link);
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.spawned-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.spawned-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--canvas);
  font-size: 12.5px;
  transition: border-color 140ms var(--ease), background 140ms var(--ease);
}

.spawned-item:hover {
  border-color: var(--border-strong);
  background: var(--surface-hover);
}

.spawned-item-title {
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.spawned-item-meta {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.status-themed.st-bench { --status-tint: var(--bench-accent); }

@media (max-width: 760px) {
  .bench-head { display: none; }
  .bench-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
    padding: 14px 14px;
  }
  .bench-counts {
    justify-content: flex-start;
  }
  .bench-row .hold-time {
    text-align: left;
    justify-self: start;
  }
}
`;
