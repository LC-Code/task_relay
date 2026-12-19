import { isTerminal, type TaskStatus } from '@taskrelay/shared';

/**
 * 重连对账判定表（client-connection §1.5 ②）。纯函数：网关负责执行动作与归属校验，
 * 本函数只产出动作列表——全分支可单测（含僵尸分支与申报互斥）。
 */

export interface HubTaskView {
  public_id: string;
  status: string;
}

export interface ReconcileDeclarations {
  running_tasks: string[];
  completed_pending: string[];
}

export type ReconcileAction =
  | { kind: 'set_running'; public_id: string }
  | { kind: 'pending_to_running'; public_id: string }
  | { kind: 'keep_waiting'; public_id: string }
  | { kind: 'await_terminal'; public_id: string }
  | { kind: 'zombie_interrupt'; public_id: string }
  | { kind: 'reject'; public_id: string; reason: 'terminal_state' | 'not_found' };

export function decideReconciliation(
  declarations: ReconcileDeclarations,
  hubTasks: HubTaskView[],
  agentOnline: boolean,
): ReconcileAction[] {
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

  // 僵尸分支：Hub running/waiting_confirm 而 Agent 在线且未申报（崩溃重启丢内存队列）
  if (agentOnline) {
    for (const task of hubTasks) {
      if (claimed.has(task.public_id)) continue;
      const status = task.status as TaskStatus;
      if (status === 'running' || status === 'waiting_confirm') {
        actions.push({ kind: 'zombie_interrupt', public_id: task.public_id });
      }
    }
  }

  return actions;
}