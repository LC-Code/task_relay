import { describe, expect, it } from 'vitest';
import {
  ASSIGNED_ZOMBIE_GRACE_MS,
  ZOMBIE_REQUEUE_MAX,
  decideAssignedZombie,
  decideReconciliation,
  type HubTaskView,
} from '../src/ws/reconcile.js';

const task = (public_id: string, status: string): HubTaskView => ({ public_id, status });

/** 宽限期/计数判定用固定基准时刻（避免真实时钟漂移影响断言） */
const NOW = Date.parse('2026-12-22T00:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const assignedTask = (public_id: string, over: Partial<HubTaskView> = {}): HubTaskView => ({
  public_id,
  status: 'assigned',
  ...over,
});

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

  it('Hub pending 未申报 → 无动作；assigned 宽限期内未申报 → 无动作（防误伤刚派发）', () => {
    const actions = decideReconciliation(
      { running_tasks: [], completed_pending: [] },
      [task('T-1', 'pending'), assignedTask('T-2', { assigned_at: ago(5_000), requeue_attempts: 0 })],
      true,
      { nowMs: NOW },
    );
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

  it('申报与僵尸互斥：申报了 assigned（超宽限）→ set_running，不进僵尸分支', () => {
    const actions = decideReconciliation(
      { running_tasks: ['T-1'], completed_pending: [] },
      [assignedTask('T-1', { assigned_at: ago(300_000), requeue_attempts: 0 })],
      true,
      { nowMs: NOW },
    );
    expect(actions).toEqual([{ kind: 'set_running', public_id: 'T-1' }]);
  });
});

describe('decideAssignedZombie（assigned 僵尸判定：宽限期 + 限次处置，bugreport §6.1/§6.2）', () => {
  it('默认常量：宽限期=看门狗 grace 同量级（120s），重派上限 2 次', () => {
    expect(ASSIGNED_ZOMBIE_GRACE_MS).toBe(120_000);
    expect(ZOMBIE_REQUEUE_MAX).toBe(2);
  });

  it('宽限期内 → null（刚派发数秒的正常瞬态不误伤）', () => {
    expect(decideAssignedZombie({ assigned_at: ago(5_000), requeue_attempts: 0 }, NOW, 120_000, 2)).toBeNull();
  });

  it('边界：恰=宽限期 → 不判（严格 >）；超 1ms → requeue', () => {
    expect(decideAssignedZombie({ assigned_at: ago(120_000), requeue_attempts: 0 }, NOW, 120_000, 2)).toBeNull();
    expect(decideAssignedZombie({ assigned_at: ago(120_001), requeue_attempts: 0 }, NOW, 120_000, 2)).toBe('requeue');
  });

  it('超宽限 + 次数未满（attempts < max）→ requeue', () => {
    expect(decideAssignedZombie({ assigned_at: ago(200_000), requeue_attempts: 0 }, NOW, 120_000, 2)).toBe('requeue');
    expect(decideAssignedZombie({ assigned_at: ago(200_000), requeue_attempts: 1 }, NOW, 120_000, 2)).toBe('requeue');
  });

  it('超宽限 + 次数已满（attempts ≥ max）→ failed（防无限循环，浮出人工）', () => {
    expect(decideAssignedZombie({ assigned_at: ago(200_000), requeue_attempts: 2 }, NOW, 120_000, 2)).toBe('failed');
    expect(decideAssignedZombie({ assigned_at: ago(200_000), requeue_attempts: 3 }, NOW, 120_000, 2)).toBe('failed');
  });

  it('assigned_at 缺失/非法 → 视为超宽限（健壮性：静默僵尸永不遗留）', () => {
    expect(decideAssignedZombie({ assigned_at: null, requeue_attempts: 0 }, NOW, 120_000, 2)).toBe('requeue');
    expect(decideAssignedZombie({ assigned_at: 'not-a-date', requeue_attempts: 0 }, NOW, 120_000, 2)).toBe('requeue');
    expect(decideAssignedZombie({}, NOW, 120_000, 2)).toBe('requeue');
  });
});

describe('decideReconciliation · assigned 僵尸分支（对账扩围）', () => {
  it('assigned × 未申报 × 超宽限 × 次数未满 → zombie_requeue', () => {
    const actions = decideReconciliation(
      { running_tasks: [], completed_pending: [] },
      [assignedTask('T-1', { assigned_at: ago(200_000), requeue_attempts: 0 })],
      true,
      { nowMs: NOW },
    );
    expect(actions).toEqual([{ kind: 'zombie_requeue', public_id: 'T-1' }]);
  });

  it('assigned × 未申报 × 超宽限 × 次数已满 → zombie_exhausted', () => {
    const actions = decideReconciliation(
      { running_tasks: [], completed_pending: [] },
      [assignedTask('T-1', { assigned_at: ago(200_000), requeue_attempts: 2 })],
      true,
      { nowMs: NOW },
    );
    expect(actions).toEqual([{ kind: 'zombie_exhausted', public_id: 'T-1' }]);
  });

  it('assigned × 未申报 × 宽限期内 → 无动作', () => {
    const actions = decideReconciliation(
      { running_tasks: [], completed_pending: [] },
      [assignedTask('T-1', { assigned_at: ago(10_000), requeue_attempts: 0 })],
      true,
      { nowMs: NOW },
    );
    expect(actions).toEqual([]);
  });

  it('Agent 离线时 assigned 不进僵尸分支（看门狗离线通道接管）', () => {
    const actions = decideReconciliation(
      { running_tasks: [], completed_pending: [] },
      [assignedTask('T-1', { assigned_at: ago(300_000), requeue_attempts: 0 })],
      false,
      { nowMs: NOW },
    );
    expect(actions).toEqual([]);
  });

  it('running 僵尸与 assigned 僵尸并存 → 各自处置动作', () => {
    const actions = decideReconciliation(
      { running_tasks: [], completed_pending: [] },
      [
        assignedTask('T-1', { assigned_at: ago(200_000), requeue_attempts: 0 }),
        task('T-2', 'running'),
        assignedTask('T-3', { assigned_at: ago(200_000), requeue_attempts: 2 }),
      ],
      true,
      { nowMs: NOW },
    );
    expect(actions).toEqual([
      { kind: 'zombie_requeue', public_id: 'T-1' },
      { kind: 'zombie_interrupt', public_id: 'T-2' },
      { kind: 'zombie_exhausted', public_id: 'T-3' },
    ]);
  });
});