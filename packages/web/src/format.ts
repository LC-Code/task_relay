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
 */
export function taskTimeInfo(task: Task, nowMs: number): TaskTimeInfo {
  const created = Date.parse(task.created_at);
  if (Number.isNaN(created)) return { label: '', value: '—', title: '任务时间缺失' };
  if (task.status === 'pending') {
    return { label: '未认领', value: formatDuration(nowMs - created), title: '创建至今未被认领的时长' };
  }
  if (isTerminal(task.status)) {
    const finished = task.finished_at ? Date.parse(task.finished_at) : nowMs;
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
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  return new Date(t).toLocaleString();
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