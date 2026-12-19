import { KANBAN_LANES, type KanbanLane, type Priority, type TaskStatus } from '@taskrelay/shared';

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

const FALLBACK_TIMEZONES = ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'Europe/London', 'America/New_York'];

/** 时区选项：优先 Intl 全量，环境不支持时回退常用列表 */
export function timezoneOptions(): string[] {
  try {
    const all = Intl.supportedValuesOf('timeZone');
    return all.length > 0 ? all : FALLBACK_TIMEZONES;
  } catch {
    return FALLBACK_TIMEZONES;
  }
}