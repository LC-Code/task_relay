/**
 * 统计看板展示格式化助手（T-110）：token 紧凑量级 / 周期时长 / 占比 / UTC 日期星期。
 * 日期口径与 hub 一致 = UTC 'YYYY-MM-DD'（stats-service 落库时区）。
 */

/** token 量紧凑格式：999 → '999'；412000 → '412K'；14100000 → '14.1M' */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1_000_000_000).toFixed(1)}B`;
}

/** 周期时长（秒 → 紧凑中文）：45s / 18m / 1h 2m / 1h / 1d 3h / 2d；null → '—'。
 *  零段省略（12h 不读作 '12h 0m'）——摘要条与列表的扫读密度 */
export function formatCycleS(s: number | null | undefined): string {
  if (s === null || s === undefined) return '—';
  const total = Math.max(0, Math.round(s));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d}d` : `${d}d ${h % 24}h`;
}

/** 占比（0..1 → '42%'；null → '—'） */
export function formatShare(x: number | null | undefined): string {
  return x === null || x === undefined ? '—' : `${Math.round(x * 100)}%`;
}

const WEEKDAYS_ZH = ['日', '一', '二', '三', '四', '五', '六'] as const;

/** UTC 日期键 'YYYY-MM-DD' → Date（UTC 零点） */
export function parseUtcDay(dateKey: string): Date {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

/** UTC 日期键 → '周一'..'周日'（getUTCDay：日=0） */
export function weekdayZh(dateKey: string): string {
  return `周${WEEKDAYS_ZH[parseUtcDay(dateKey).getUTCDay()]}`;
}

/** UTC 日期键 → 'M/D'（峰值日等紧凑展示） */
export function formatDayShort(dateKey: string): string {
  const [, , m, d] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey) ?? [];
  return m && d ? `${Number(m)}/${Number(d)}` : dateKey;
}

/** 星期表头（横=星期，周一起始——与热力图列序一致） */
export const WEEKDAY_HEADERS = ['一', '二', '三', '四', '五', '六', '日'] as const;