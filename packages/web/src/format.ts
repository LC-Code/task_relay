import { isTerminal } from '@taskrelay/shared';
import type { Task } from './api/types';

/** 毫秒 → "45s" / "1m 5s" / "1h 2m"（负数按 0） */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * 数据库时间戳解析（修正 +8h 虚高 bug）：Hub SQLite `datetime('now')` 落库为
 * UTC 空格分隔串（如 "2026-12-21 16:28:52"，**无时区标记**），浏览器 `Date.parse`
 * 会误作本地时区 → 时刻提前一个时区偏移（东八区 +8h），时长类展示全部虚高。
 * 本函数将无时区标记（无 Z / ±hh:mm）的串按 UTC 解析；带标记（toISOString 产物）原样解析。
 * null/空/不可解析 → NaN。
 */
export function parseDbTimestamp(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const trimmed = value.trim();
  if (/(?:Z|[+-]\d{2}(?::?\d{2}))$/i.test(trimmed)) return Date.parse(trimmed);
  return Date.parse(trimmed.includes('T') ? `${trimmed}Z` : `${trimmed.replace(' ', 'T')}Z`);
}

export interface TaskTimeInfo {
  /** 口径标签前缀：未认领 / 耗时 / 已进行 */
  label: string;
  /** 格式化时长（formatDuration 口径）；时间缺失为 '—' */
  value: string;
  /** 悬浮提示：统计口径说明 */
  title: string;
}

/**
 * 便签时间口径（T-46）：待认领 = 未认领时长（created_at → now）；
 * 终态 = 创建→完成耗时（created_at → finished_at，缺失回退 now）；
 * 其余进行中状态 = 已进行时长（created_at → now）。
 * 时间戳经 parseDbTimestamp 解析（SQLite 无时区标记串按 UTC，修正 +8h 虚高）。
 */
export function taskTimeInfo(task: Task, nowMs: number): TaskTimeInfo {
  const created = parseDbTimestamp(task.created_at);
  if (Number.isNaN(created)) return { label: '', value: '—', title: '任务时间缺失' };
  if (task.status === 'pending') {
    return { label: '未认领', value: formatDuration(nowMs - created), title: '创建至今未被认领的时长' };
  }
  if (isTerminal(task.status)) {
    const finishedParsed = task.finished_at ? parseDbTimestamp(task.finished_at) : Number.NaN;
    const finished = Number.isNaN(finishedParsed) ? nowMs : finishedParsed;
    return { label: '耗时', value: formatDuration(finished - created), title: '创建 → 完成的耗时' };
  }
  return { label: '已进行', value: formatDuration(nowMs - created), title: '创建至今（执行中）的时长' };
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = parseDbTimestamp(iso);
  if (Number.isNaN(t)) return '—';
  return new Date(t).toLocaleString();
}

/**
 * 对话流中文短时间（T-78 对话紧凑化）：今天/昨天 → 「今天 HH:mm」/「昨天 HH:mm」；
 * 今年其余 → 「M/D HH:mm」；跨年 → 「YYYY/M/D HH:mm」。替换英文 locale 长格式，
 * 组首时间戳用中文习惯短格式。经 parseDbTimestamp 解析（SQLite 无时区标记串按 UTC）；
 * 无效 → '—'；未来时刻（客户端时钟偏差）按「今天」兜底。
 */
export function formatChatTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  const t = parseDbTimestamp(iso);
  if (Number.isNaN(t)) return '—';
  const d = new Date(t);
  const now = new Date(nowMs);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const dayStart = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
  if (days <= 0) return `今天 ${hm}`;
  if (days === 1) return `昨天 ${hm}`;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
}

/** 相对时间档位上限（天）：超过即回退本地日期，避免「365 天前」这类无信息量表述 */
const RELATIVE_DAYS_MAX = 30;

/**
 * 相对时间（T-69 移动端列表卡片）：刚刚 / N 分钟前 / N 小时前 / N 天前；
 * 超 30 天回退本地日期。未来时刻（客户端时钟偏差）按「刚刚」兜底；
 * 时间戳经 parseDbTimestamp 解析（SQLite 无时区标记串按 UTC）。
 */
export function formatRelativeTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  const t = parseDbTimestamp(iso);
  if (Number.isNaN(t)) return '—';
  const diff = nowMs - t;
  if (diff < 60_000) return '刚刚';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days <= RELATIVE_DAYS_MAX) return `${days} 天前`;
  return new Date(t).toLocaleDateString();
}

/** 安全 JSON 解析（DB JSON 列 / options_json 等）：失败返回 fallback */
export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T | null = null): T | null {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}