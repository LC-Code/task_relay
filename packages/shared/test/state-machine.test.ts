import { describe, expect, it } from 'vitest';
import {
  CANCELABLE_STATUSES,
  CLOSE_CODE_SEMANTICS,
  CLOSE_CODES,
  KANBAN_LANES,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TERMINAL_STATUSES,
  USER_PUSH_EVENTS,
  canCancel,
  canTransition,
  isTerminal,
  laneOf,
  nextStatuses,
} from '../src/index.js';

/** docs/architecture.md §3 迁移主表的字面副本——本测试是主表的防漂移锁
 *  （T-β：cancelled→pending 手动重排队复活边入表） */
const MASTER_TABLE: Record<string, string[]> = {
  pending: ['assigned', 'running', 'cancelled', 'done', 'failed'],
  assigned: ['running', 'pending', 'cancelled', 'done', 'failed'],
  running: ['waiting_confirm', 'done', 'failed', 'cancelled', 'interrupted'],
  waiting_confirm: ['running', 'done', 'failed', 'cancelled', 'interrupted'],
  interrupted: ['running', 'done', 'failed', 'pending'],
  done: [],
  failed: [],
  cancelled: ['pending'],
};

const sorted = (xs: readonly string[]) => [...xs].sort();

describe('状态机主表（architecture §3 防漂移锁）', () => {
  it('状态枚举与主表键集合一致', () => {
    expect(sorted(TASK_STATUSES)).toEqual(sorted(Object.keys(MASTER_TABLE)));
    expect(sorted(TERMINAL_STATUSES)).toEqual(['cancelled', 'done', 'failed']);
  });

  it('TASK_TRANSITIONS 与主表逐状态逐迁移一致', () => {
    for (const status of TASK_STATUSES) {
      expect(sorted(TASK_TRANSITIONS[status]), status).toEqual(sorted(MASTER_TABLE[status] ?? []));
    }
  });

  it('主表之外不存在任何合法迁移（8×8 全矩阵）', () => {
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        const legal = (MASTER_TABLE[from] ?? []).includes(to);
        expect(canTransition(from, to), `${from}->${to}`).toBe(legal);
      }
    }
  });

  it('终止态守卫：done/failed 无任何出边；cancelled 仅保留 pending 重排队复活边（T-β）', () => {
    expect(isTerminal('cancelled')).toBe(true); // cancelled 仍属终止态（守卫语义不变）
    for (const t of ['done', 'failed'] as const) {
      expect(isTerminal(t)).toBe(true);
      expect(nextStatuses(t)).toEqual([]);
      for (const to of TASK_STATUSES) {
        expect(canTransition(t, to)).toBe(false);
      }
    }
    expect(nextStatuses('cancelled')).toEqual(['pending']);
    for (const to of TASK_STATUSES) {
      expect(canTransition('cancelled', to), `cancelled->${to}`).toBe(to === 'pending');
    }
    for (const s of TASK_STATUSES.filter((x) => !TERMINAL_STATUSES.includes(x))) {
      expect(isTerminal(s)).toBe(false);
    }
  });

  it('canCancel 集合 = pending/assigned/running/waiting_confirm', () => {
    expect(sorted(CANCELABLE_STATUSES)).toEqual(['assigned', 'pending', 'running', 'waiting_confirm']);
    for (const s of TASK_STATUSES) {
      expect(canCancel(s), s).toBe(CANCELABLE_STATUSES.includes(s));
    }
  });

  it('看板泳道映射覆盖全部状态且互斥（partition）', () => {
    const covered = Object.values(KANBAN_LANES).flat();
    expect(sorted(covered)).toEqual(sorted(TASK_STATUSES));
    expect(new Set(covered).size).toBe(covered.length);
    for (const s of TASK_STATUSES) {
      const lanes = Object.entries(KANBAN_LANES).filter(([, sts]) => sts.includes(s)).map(([k]) => k);
      expect(lanes).toHaveLength(1);
      expect(laneOf(s)).toBe(lanes[0]);
    }
    expect(Object.keys(KANBAN_LANES)).toEqual(['pending_claim', 'executing', 'waiting_confirm', 'delivered', 'terminated']);
  });
});

describe('关闭码与推送事件名', () => {
  it('关闭码语义表齐全且码值在 4000-4999', () => {
    expect(Object.values(CLOSE_CODES).sort((a, b) => a - b)).toEqual([4401, 4403, 4409, 4410, 4429]);
    for (const code of Object.values(CLOSE_CODES)) {
      expect(code).toBeGreaterThanOrEqual(4000);
      expect(code).toBeLessThanOrEqual(4999);
      expect(typeof CLOSE_CODE_SEMANTICS[code]).toBe('string');
      expect(CLOSE_CODE_SEMANTICS[code].length).toBeGreaterThan(0);
    }
    expect(CLOSE_CODES.SUPERSEDED).toBe(4410);
  });

  it('用户推送事件名恰好 9 个且与文档一致（T-79 乙 +task.live_diff，经需求方批准）', () => {
    expect([...USER_PUSH_EVENTS].sort()).toEqual([
      'agent.status',
      'chat.event',
      'schedule.fired',
      'task.artifact',
      'task.created',
      'task.event',
      'task.live_diff',
      'task.message',
      'task.status',
    ]);
  });
});