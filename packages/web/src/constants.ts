import { KANBAN_LANES, type KanbanLane, type NotificationType, type Priority, type TaskStatus } from '@taskrelay/shared';

/** 看板泳道顺序（与 shared KANBAN_LANES 单一事实源对齐） */
export const LANE_ORDER = Object.keys(KANBAN_LANES) as KanbanLane[];

export const LANE_LABELS: Record<KanbanLane, string> = {
  pending_claim: '待认领',
  executing: '执行中',
  waiting_confirm: '待确认',
  delivered: '交付',
  terminated: '终止',
};

export const STATUS_LABELS: Record<TaskStatus, string> = {
  pending: '等待认领',
  assigned: '已派发',
  running: '执行中',
  waiting_confirm: '待确认',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

export const PRIORITY_LABELS: Record<Priority, string> = {
  low: '低',
  medium: '中',
  high: '高',
  urgent: '紧急',
};

/** 系统通知类型标签（与 shared NOTIFICATION_TYPES 单一事实源对齐） */
export const NOTIFICATION_LABELS: Record<NotificationType, string> = {
  task_done: '任务完成',
  task_failed: '任务失败',
  task_waiting_confirm: '任务待确认',
};

/** 核心时区（Intl.supportedValuesOf 不含 'UTC' 别名，必须显式兜底） */
const CORE_TIMEZONES = ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'Europe/London', 'America/New_York'];

/** 时区选项：核心列表 + Intl 全量（去重）；环境不支持 Intl 时回退核心列表 */
export function timezoneOptions(): string[] {
  let intlList: string[] = [];
  try {
    intlList = Intl.supportedValuesOf('timeZone');
  } catch {
    intlList = [];
  }
  const merged = [...CORE_TIMEZONES];
  for (const tz of intlList) {
    if (!merged.includes(tz)) merged.push(tz);
  }
  return merged;
}