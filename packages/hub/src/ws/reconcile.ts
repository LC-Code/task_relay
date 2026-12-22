import { isTerminal, LIMITS, type TaskStatus } from '@taskrelay/shared';

/**
 * 重连对账判定表（client-connection §1.5 ②）。纯函数：网关负责执行动作与归属校验，
 * 本函数只产出动作列表——全分支可单测（含僵尸分支与申报互斥）。
 */

/**
 * assigned 僵尸宽限期（bugreport-assigned-zombie-stuck §6.1）：assign 帧发出后
 * LIMITS.GRACE_S（120s，与看门狗 grace 同量级）内未收到 started 才判僵尸——
 * assigned+未申报是派发后数秒的正常瞬态（agent 正在启动执行器），须防误伤。
 */
export const ASSIGNED_ZOMBIE_GRACE_MS = LIMITS.GRACE_S * 1000;

/**
 * 僵尸自动回队重派上限（§6.2 防无限循环）：超限置 failed 浮出人工
 * （主表 assigned→failed 为合法落点；assigned→interrupted 不在钉死主表内，不可用）。
 */
export const ZOMBIE_REQUEUE_MAX = 2;

export interface HubTaskView {
  public_id: string;
  status: string;
  /** assigned 僵尸判定依据（仅未申报 assigned 行携带）：派发时刻 ISO + 自动回队计数 */
  assigned_at?: string | null;
  requeue_attempts?: number;
}

export interface ReconcileDeclarations {
  running_tasks: string[];
  completed_pending: string[];
}

export interface ReconcileOpts {
  /** 判定基准时刻（缺省 Date.now()；单测注入固定值防时钟漂移） */
  nowMs?: number;
  /** assigned 僵尸宽限期（缺省 ASSIGNED_ZOMBIE_GRACE_MS） */
  graceMs?: number;
  /** 自动回队重派上限（缺省 ZOMBIE_REQUEUE_MAX） */
  maxRequeues?: number;
}

export type ReconcileAction =
  | { kind: 'set_running'; public_id: string }
  | { kind: 'pending_to_running'; public_id: string }
  | { kind: 'keep_waiting'; public_id: string }
  | { kind: 'await_terminal'; public_id: string }
  | { kind: 'zombie_interrupt'; public_id: string }
  | { kind: 'zombie_requeue'; public_id: string }
  | { kind: 'zombie_exhausted'; public_id: string }
  | { kind: 'reject'; public_id: string; reason: 'terminal_state' | 'not_found' };

/**
 * assigned 僵尸判定（对账与周期扫描共用同一判定函数——DRY）：
 * 超宽限未 started → 'requeue'（次数未满）/ 'failed'（次数已满，防无限循环）；宽限期内 → null。
 * assigned_at 缺失/非法视为超宽限：正常写路径（assignTask/updateTaskStatus CASE）必写该列，
 * 缺失即数据异常——宁可回队也不留静默僵尸（T-48 教训：静默独占并发槽）。
 */
export function decideAssignedZombie(
  task: Pick<HubTaskView, 'assigned_at' | 'requeue_attempts'>,
  nowMs: number,
  graceMs: number,
  maxRequeues: number,
): 'requeue' | 'failed' | null {
  const assignedMs = task.assigned_at ? Date.parse(task.assigned_at) : NaN;
  const aged = !Number.isFinite(assignedMs) || nowMs - assignedMs > graceMs;
  if (!aged) return null;
  return (task.requeue_attempts ?? 0) >= maxRequeues ? 'failed' : 'requeue';
}

export function decideReconciliation(
  declarations: ReconcileDeclarations,
  hubTasks: HubTaskView[],
  agentOnline: boolean,
  opts: ReconcileOpts = {},
): ReconcileAction[] {
  const nowMs = opts.nowMs ?? Date.now();
  const graceMs = opts.graceMs ?? ASSIGNED_ZOMBIE_GRACE_MS;
  const maxRequeues = opts.maxRequeues ?? ZOMBIE_REQUEUE_MAX;
  const byId = new Map(hubTasks.map((t) => [t.public_id, t]));
  const claimed = new Set<string>();
  const actions: ReconcileAction[] = [];

  for (const id of declarations.running_tasks) {
    claimed.add(id);
    const task = byId.get(id);
    if (!task) {
      actions.push({ kind: 'reject', public_id: id, reason: 'not_found' });
      continue;
    }
    const status = task.status as TaskStatus;
    if (isTerminal(status)) {
      actions.push({ kind: 'reject', public_id: id, reason: 'terminal_state' });
    } else if (status === 'pending') {
      actions.push({ kind: 'pending_to_running', public_id: id });
    } else if (status === 'waiting_confirm') {
      actions.push({ kind: 'keep_waiting', public_id: id });
    } else {
      // assigned / running / interrupted
      actions.push({ kind: 'set_running', public_id: id });
    }
  }

  for (const id of declarations.completed_pending) {
    claimed.add(id);
    const task = byId.get(id);
    if (!task) {
      actions.push({ kind: 'reject', public_id: id, reason: 'not_found' });
      continue;
    }
    const status = task.status as TaskStatus;
    if (isTerminal(status)) {
      actions.push({ kind: 'reject', public_id: id, reason: 'terminal_state' });
    } else {
      // 非终态：待终态确认——对账完成（flush）前禁止派发
      actions.push({ kind: 'await_terminal', public_id: id });
    }
  }

  // 僵尸分支：Hub running/waiting_confirm 而 Agent 在线且未申报（崩溃重启丢内存队列）；
  // assigned 扩围（bugreport §6.1）：超宽限未申报 = assign 帧丢失形态 → 限次回队重派/超限 failed
  if (agentOnline) {
    for (const task of hubTasks) {
      if (claimed.has(task.public_id)) continue;
      const status = task.status as TaskStatus;
      if (status === 'running' || status === 'waiting_confirm') {
        actions.push({ kind: 'zombie_interrupt', public_id: task.public_id });
      } else if (status === 'assigned') {
        const decision = decideAssignedZombie(task, nowMs, graceMs, maxRequeues);
        if (decision === 'requeue') actions.push({ kind: 'zombie_requeue', public_id: task.public_id });
        else if (decision === 'failed') actions.push({ kind: 'zombie_exhausted', public_id: task.public_id });
      }
    }
  }

  return actions;
}