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
 * 任务耗时标签：started_at → finished_at（终态）或 → now（进行中）；
 * 未开始任务回退 assigned_at → created_at 的排队时长。
 */
export function formatTaskElapsed(task: Task, nowMs: number): string {
  const origin = Date.parse(task.started_at ?? task.assigned_at ?? task.created_at);
  const end = task.finished_at ? Date.parse(task.finished_at) : nowMs;
  if (Number.isNaN(origin)) return '—';
  return formatDuration(end - origin);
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