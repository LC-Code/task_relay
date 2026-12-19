import { describe, expect, it } from 'vitest';
import { decideReconciliation, type HubTaskView } from '../src/ws/reconcile.js';

const task = (public_id: string, status: string): HubTaskView => ({ public_id, status });

describe('decideReconciliation（client-connection §1.5 全分支判定表）', () => {
  it('running_tasks × assigned/running/interrupted → set_running', () => {
    for (const st of ['assigned', 'running', 'interrupted']) {
      const actions = decideReconciliation(
        { running_tasks: ['T-1'], completed_pending: [] },
        [task('T-1', st)],
        true,
      );
      expect(actions).toEqual([{ kind: 'set_running', public_id: 'T-1' }]);
    }
  });

  it('running_tasks × pending → pending_to_running（归属校验由网关执行）', () => {
    const actions = decideReconciliation({ running_tasks: ['T-1'], completed_pending: [] }, [task('T-1', 'pending')], true);
    expect(actions).toEqual([{ kind: 'pending_to_running', public_id: 'T-1' }]);
  });

  it('running_tasks × waiting_confirm → keep_waiting', () => {
    const actions = decideReconciliation({ running_tasks: ['T-1'], completed_pending: [] }, [task('T-1', 'waiting_confirm')], true);
    expect(actions).toEqual([{ kind: 'keep_waiting', public_id: 'T-1' }]);
  });

  it('running_tasks × 终态/不存在 → reject（terminal_state / not_found）', () => {
    const terminal = decideReconciliation({ running_tasks: ['T-1'], completed_pending: [] }, [task('T-1', 'done')], true);
    expect(terminal).toEqual([{ kind: 'reject', public_id: 'T-1', reason: 'terminal_state' }]);
    const missing = decideReconciliation({ running_tasks: ['T-9'], completed_pending: [] }, [], true);
    expect(missing).toEqual([{ kind: 'reject', public_id: 'T-9', reason: 'not_found' }]);
  });

  it('completed_pending × 非终态 → await_terminal；× 终态/不存在 → reject', () => {
    const wait = decideReconciliation({ running_tasks: [], completed_pending: ['T-1'] }, [task('T-1', 'interrupted')], true);
    expect(wait).toEqual([{ kind: 'await_terminal', public_id: 'T-1' }]);
    const term = decideReconciliation({ running_tasks: [], completed_pending: ['T-1'] }, [task('T-1', 'done')], true);
    expect(term).toEqual([{ kind: 'reject', public_id: 'T-1', reason: 'terminal_state' }]);
    const miss = decideReconciliation({ running_tasks: [], completed_pending: ['T-8'] }, [], true);
    expect(miss).toEqual([{ kind: 'reject', public_id: 'T-8', reason: 'not_found' }]);
  });

  it('僵尸分支：Hub running/waiting_confirm + Agent 在线 + 未申报 → zombie_interrupt', () => {
    const actions = decideReconciliation(
      { running_tasks: [], completed_pending: [] },
      [task('T-1', 'running'), task('T-2', 'waiting_confirm'), task('T-3', 'pending'), task('T-4', 'done')],
      true,
    );
    expect(actions).toEqual([
      { kind: 'zombie_interrupt', public_id: 'T-1' },
      { kind: 'zombie_interrupt', public_id: 'T-2' },
    ]);
  });

  it('Agent 离线时不产生僵尸分支（等看门狗）', () => {
    const actions = decideReconciliation({ running_tasks: [], completed_pending: [] }, [task('T-1', 'running')], false);
    expect(actions).toEqual([]);
  });

  it('Hub pending/assigned 未申报 → 无动作', () => {
    const actions = decideReconciliation({ running_tasks: [], completed_pending: [] }, [task('T-1', 'pending'), task('T-2', 'assigned')], true);
    expect(actions).toEqual([]);
  });

  it('申报与僵尸互斥：申报了 running 的任务不再进僵尸分支', () => {
    const actions = decideReconciliation(
      { running_tasks: ['T-1'], completed_pending: ['T-2'] },
      [task('T-1', 'running'), task('T-2', 'interrupted')],
      true,
    );
    expect(actions).toEqual([
      { kind: 'set_running', public_id: 'T-1' },
      { kind: 'await_terminal', public_id: 'T-2' },
    ]);
  });
});