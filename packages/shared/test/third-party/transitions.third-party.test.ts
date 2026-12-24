/**
 * 第三方独立验收测试——状态机/迁移主表（独立来源重建）。
 *
 * 期望矩阵不是从 src 抄的，而是逐行转录 docs/architecture.md §3「状态机主表」
 * （保留触发列作为审计线索），再以属性测试对拍 TASK_TRANSITIONS / canTransition /
 * nextStatuses，并覆盖 8×8 全矩阵、终止态守卫、可取消集合一致性、看板 partition。
 * 与既有 test/state-machine.test.ts 角度不同：那边是主表字面副本防漂移锁，
 * 这边是"文档行→集合→全矩阵"的独立重建 + 跨常量一致性（canCancel ⟺ 有 cancelled 出边）。
 */
import { describe, expect, it } from 'vitest';
import {
  CANCELABLE_STATUSES,
  KANBAN_LANES,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TERMINAL_STATUSES,
  canCancel,
  canTransition,
  isTerminal,
  laneOf,
  nextStatuses,
  type TaskStatus,
} from '../../src/index.js';

/** 转录自 docs/architecture.md §3 主表（from | to | 触发），25 条唯一迁移
 *  （T-β 修订：+cancelled→pending 手动重排队复活边，经需求方批准） */
const DOC_ROWS: ReadonlyArray<{ from: TaskStatus; to: TaskStatus; trigger: string }> = [
  { from: 'pending', to: 'assigned', trigger: 'Hub 派发（≤max_concurrency，排除 running_tasks+completed_pending）' },
  { from: 'assigned', to: 'running', trigger: 'started{task_id,session_id} 上行' },
  { from: 'assigned', to: 'pending', trigger: '看门狗（grace 内未 started）/ supersession 回退' },
  { from: 'pending', to: 'running', trigger: '对账：running_tasks×pending 经归属校验' },
  { from: 'running', to: 'waiting_confirm', trigger: '最终输出层 ASK 确认' },
  { from: 'waiting_confirm', to: 'running', trigger: '用户答复（answer 下行）' },
  { from: 'waiting_confirm', to: 'done', trigger: 'complete 到达（问题作废接受落 done）' },
  { from: 'waiting_confirm', to: 'failed', trigger: '执行错误/timeout' },
  { from: 'waiting_confirm', to: 'cancelled', trigger: '用户取消' },
  { from: 'waiting_confirm', to: 'interrupted', trigger: '看门狗（Agent 离线超 grace）' },
  { from: 'running', to: 'done', trigger: 'complete' },
  { from: 'running', to: 'failed', trigger: 'fail' },
  { from: 'running', to: 'cancelled', trigger: '取消传播（abort 后不回写终态）' },
  { from: 'running', to: 'interrupted', trigger: '看门狗 / 对账"在线未申报"分支' },
  { from: 'pending', to: 'cancelled', trigger: '取消' },
  { from: 'assigned', to: 'cancelled', trigger: '取消' },
  { from: 'pending', to: 'done', trigger: '对账 flush 补传终态' },
  { from: 'pending', to: 'failed', trigger: '对账 flush 补传终态' },
  { from: 'assigned', to: 'done', trigger: '对账 flush（grace 未到时到达）' },
  { from: 'assigned', to: 'failed', trigger: '对账 flush' },
  { from: 'interrupted', to: 'running', trigger: '对账恢复（Agent 重连申报）' },
  { from: 'interrupted', to: 'done', trigger: '对账 flush 补传终态' },
  { from: 'interrupted', to: 'failed', trigger: '对账 flush 补传终态' },
  { from: 'interrupted', to: 'pending', trigger: '手动重排队（同任务）' },
  { from: 'cancelled', to: 'pending', trigger: '手动重排队（同任务；T-β 伴随频道模型——cancelled 可复活重跑）' },
];

/** 由文档行独立重建期望矩阵 */
function expectedMatrix(): Record<TaskStatus, TaskStatus[]> {
  const m = Object.fromEntries(TASK_STATUSES.map((s) => [s, [] as TaskStatus[]])) as Record<
    TaskStatus,
    TaskStatus[]
  >;
  for (const row of DOC_ROWS) m[row.from].push(row.to);
  return m;
}

const EXPECTED = expectedMatrix();
const sorted = (xs: readonly string[]) => [...xs].sort();

describe('迁移主表：文档行重建 vs 实现（architecture §3）', () => {
  it('文档行转录本身无重复 (from,to) 对（测试自检）', () => {
    const seen = new Set<string>();
    for (const r of DOC_ROWS) {
      const key = `${r.from}->${r.to}`;
      expect(seen.has(key), `duplicate doc row ${key}`).toBe(false);
      seen.add(key);
    }
    expect(DOC_ROWS).toHaveLength(25);
  });

  it('TASK_TRANSITIONS 与文档重建矩阵逐状态一致（含顺序无关比较）', () => {
    for (const s of TASK_STATUSES) {
      expect(sorted(TASK_TRANSITIONS[s]), s).toEqual(sorted(EXPECTED[s]));
    }
  });

  it('8×8 全矩阵：canTransition 与文档一致（含全部非法迁移）', () => {
    let legalCount = 0;
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        const legal = EXPECTED[from].includes(to);
        expect(canTransition(from, to), `${from}->${to}`).toBe(legal);
        if (legal) legalCount++;
      }
    }
    // 25 条唯一迁移全为合法（主表不含自环）
    expect(legalCount).toBe(25);
  });

  it('nextStatuses 与 canTransition 一致；列表无重复、目标均为合法状态', () => {
    for (const s of TASK_STATUSES) {
      const ns = nextStatuses(s);
      expect(new Set(ns).size, `${s} duplicates`).toBe(ns.length);
      for (const t of ns) {
        expect(TASK_STATUSES).toContain(t);
        expect(canTransition(s, t)).toBe(true);
      }
      // 不在 nextStatuses 中的目标必为非法
      for (const t of TASK_STATUSES) {
        if (!ns.includes(t)) expect(canTransition(s, t), `${s}!>${t}`).toBe(false);
      }
    }
  });

  it('无自环迁移（任何状态不能直接迁移到自身）', () => {
    for (const s of TASK_STATUSES) {
      expect(canTransition(s, s), `${s}->${s}`).toBe(false);
    }
  });
});

describe('终止态守卫（done/failed/cancelled 后写入一律拒绝）', () => {
  it('isTerminal 恰好覆盖三个终止态', () => {
    expect(sorted(TERMINAL_STATUSES)).toEqual(['cancelled', 'done', 'failed']);
    for (const s of TASK_STATUSES) {
      expect(isTerminal(s), s).toBe(TERMINAL_STATUSES.includes(s));
    }
  });

  it('终止态守卫：done/failed 零出边；cancelled 仅保留 pending 重排队复活边（T-β）', () => {
    for (const s of TASK_STATUSES) {
      const outs = TASK_STATUSES.filter((t) => canTransition(s, t));
      if (s === 'cancelled') {
        expect(outs).toEqual(['pending']); // 唯一复活边：手动重排队
      } else {
        expect(isTerminal(s), s).toBe(outs.length === 0);
      }
    }
  });

  it('终止态不可取消（取消只作用于可取消集合）', () => {
    for (const t of TERMINAL_STATUSES) {
      expect(canCancel(t), t).toBe(false);
    }
  });
});

describe('可取消集合一致性（PRD F3）', () => {
  it('CANcancel 集合 = pending/assigned/running/waiting_confirm', () => {
    expect(sorted(CANCELABLE_STATUSES)).toEqual(['assigned', 'pending', 'running', 'waiting_confirm']);
  });

  it('canCancel(s) ⟺ 存在 s→cancelled 合法迁移（跨常量一致性）', () => {
    for (const s of TASK_STATUSES) {
      expect(canCancel(s), s).toBe(canTransition(s, 'cancelled'));
    }
  });

  it('可取消态的取消迁移在文档主表中有行对应', () => {
    for (const s of CANCELABLE_STATUSES) {
      expect(
        DOC_ROWS.some((r) => r.from === s && r.to === 'cancelled'),
        `${s}→cancelled doc row`,
      ).toBe(true);
    }
  });
});

describe('看板泳道映射（PRD F3 文字语义独立核对）', () => {
  // PRD F3：待领=pending；执行=assigned+running；待确认=waiting_confirm；
  //         交付=done；终止=failed+cancelled+interrupted
  const PRD_LANES: Record<string, TaskStatus[]> = {
    pending_claim: ['pending'],
    executing: ['assigned', 'running'],
    waiting_confirm: ['waiting_confirm'],
    delivered: ['done'],
    terminated: ['failed', 'cancelled', 'interrupted'],
  };

  it('KANBAN_LANES 内容与 PRD F3 文字逐泳道一致', () => {
    for (const [lane, statuses] of Object.entries(PRD_LANES)) {
      expect(sorted(KANBAN_LANES[lane as keyof typeof KANBAN_LANES]), lane).toEqual(sorted(statuses));
    }
    expect(Object.keys(KANBAN_LANES)).toEqual(Object.keys(PRD_LANES));
  });

  it('partition：每个状态恰属一个泳道；laneOf 与泳道成员一致', () => {
    const flat = Object.values(KANBAN_LANES).flat();
    expect(sorted(flat)).toEqual(sorted(TASK_STATUSES)); // 全覆盖
    expect(new Set(flat).size).toBe(flat.length); // 无重叠
    for (const s of TASK_STATUSES) {
      const lane = laneOf(s);
      expect(KANBAN_LANES[lane]).toContain(s);
      // 终止泳道 = 终止态 + interrupted（非 TERMINAL_STATUSES 子集，注意 interrupted 不属 TERMINAL）
      if (lane === 'terminated') {
        expect(isTerminal(s)).toBe(s !== 'interrupted');
      }
    }
  });
});

describe('关键机制路径回归锁（v2.1 补全项逐条）', () => {
  const must: Array<[TaskStatus, TaskStatus, string]> = [
    ['running', 'waiting_confirm', '问答环入'],
    ['waiting_confirm', 'running', '问答环出（用户答复）'],
    ['waiting_confirm', 'done', '问题作废接受落 done'],
    ['waiting_confirm', 'failed', 'wc 期间执行错误'],
    ['waiting_confirm', 'cancelled', 'wc 可取消'],
    ['waiting_confirm', 'interrupted', 'wc 看门狗'],
    ['pending', 'running', '对账 pending→running'],
    ['assigned', 'pending', '看门狗/supersession 回退'],
    ['pending', 'done', 'flush 落点'],
    ['pending', 'failed', 'flush 落点'],
    ['assigned', 'done', 'flush 落点'],
    ['assigned', 'failed', 'flush 落点'],
    ['interrupted', 'done', 'flush 落点'],
    ['interrupted', 'failed', 'flush 落点'],
    ['interrupted', 'running', '对账恢复'],
    ['interrupted', 'pending', '手动重排队（同任务）'],
    ['running', 'interrupted', '僵尸分支'],
    ['running', 'cancelled', '取消传播'],
  ];
  it.each(must)('%s → %s（%s）', (from, to, why) => {
    expect(canTransition(from, to), why).toBe(true);
  });

  it('interrupted 无 cancelled 出边（终止路径只经 done/failed，取消在终止前发生）', () => {
    expect(canTransition('interrupted', 'cancelled')).toBe(false);
  });

  it('pending 无 waiting_confirm/done 直达以外的旁路：pending 不能直接到 waiting_confirm/interrupted', () => {
    expect(canTransition('pending', 'waiting_confirm')).toBe(false);
    expect(canTransition('pending', 'interrupted')).toBe(false);
  });
});