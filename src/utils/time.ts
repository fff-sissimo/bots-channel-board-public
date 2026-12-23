const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0');
}

/**
 * 固定オフセット (+09:00) の ISO-8601 文字列を返す。
 * SQLite 上で文字列比較しても時系列順が一致する。
 */
export function toJstIso(date: Date = new Date()): string {
  const jst = new Date(date.getTime() + JST_OFFSET_MS);
  const y = jst.getUTCFullYear();
  const m = pad(jst.getUTCMonth() + 1);
  const d = pad(jst.getUTCDate());
  const hh = pad(jst.getUTCHours());
  const mm = pad(jst.getUTCMinutes());
  const ss = pad(jst.getUTCSeconds());
  const ms = pad(jst.getUTCMilliseconds(), 3);
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}.${ms}+09:00`;
}

export function nowIso(now: Date = new Date()): string {
  return toJstIso(now);
}

export function addHoursIso(base: Date, hours: number): string {
  return toJstIso(new Date(base.getTime() + hours * 60 * 60 * 1000));
}

export function subtractHoursIso(base: Date, hours: number): string {
  return toJstIso(new Date(base.getTime() - hours * 60 * 60 * 1000));
}

export function diffSeconds(fromIso: string, toDate: Date = new Date()): number {
  const fromMs = Date.parse(fromIso);
  if (Number.isNaN(fromMs)) return 0;
  return Math.max(0, Math.floor((toDate.getTime() - fromMs) / 1000));
}

export function diffHours(fromIso: string, toDate: Date = new Date()): number {
  return diffSeconds(fromIso, toDate) / 3600;
}

export function formatDurationJa(seconds: number): string {
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 24) return remMin > 0 ? `${hours}時間${remMin}分` : `${hours}時間`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}日${remHours}時間` : `${days}日`;
}

export function formatRelativeJa(iso: string | null, now: Date = new Date()): string {
  if (!iso) return '未活動';
  const sec = diffSeconds(iso, now);
  if (sec < 60) return 'たった今';
  return `${formatDurationJa(sec)}前`;
}

export function formatRemainingJa(deadlineIso: string | null, now: Date = new Date()): string | null {
  if (!deadlineIso) return null;
  const ms = Date.parse(deadlineIso) - now.getTime();
  if (Number.isNaN(ms)) return null;
  if (ms <= 0) return '期限超過';
  return `残り ${formatDurationJa(Math.floor(ms / 1000))}`;
}

export function formatShortJst(iso: string): string {
  // "2026-12-22T02:18:16.123+09:00" -> "12/22 02:18"
  const match = iso.match(/^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!match) return iso;
  return `${match[1]}/${match[2]} ${match[3]}:${match[4]}`;
}
