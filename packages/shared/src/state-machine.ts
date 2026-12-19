import {
  CANCELABLE_STATUSES,
  KANBAN_LANES,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TERMINAL_STATUSES,
  type KanbanLane,
  type TaskStatus,
} from './constants.js';

const transitionSets: ReadonlyMap<TaskStatus, ReadonlySet<TaskStatus>> = new Map(
  TASK_STATUSES.map((s) => [s, new Set<TaskStatus>(TASK_TRANSITIONS[s])]),
);

/** 合法迁移判定（主表唯一入口） */
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return transitionSets.get(from)?.has(to) ?? false;
}

/** 当前状态的全部合法后继 */
export function nextStatuses(status: TaskStatus): readonly TaskStatus[] {
  return TASK_TRANSITIONS[status];
}

/** 终止态守卫判定 */
export function isTerminal(status: TaskStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** 可取消判定（PRD F3 可取消集合） */
export function canCancel(status: TaskStatus): boolean {
  return (CANCELABLE_STATUSES as readonly string[]).includes(status);
}

/** 状态 → 看板泳道（partition 保证唯一） */
export function laneOf(status: TaskStatus): KanbanLane {
  for (const [lane, statuses] of Object.entries(KANBAN_LANES) as [KanbanLane, readonly TaskStatus[]][]) {
    if (statuses.includes(status)) return lane;
  }
  throw new Error(`laneOf: no lane covers status "${status}"`);
}