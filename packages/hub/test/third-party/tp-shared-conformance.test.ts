/**
 * 第三方验收 A：shared 协议常量 ↔ 文档规格对拍（独立重建期望值，不复用实现者测试）。
 * 规格来源：architecture §3 迁移主表/看板映射（M8）、§6；client-connection §6（关闭码语义表、
 * wire↔列映射、命名统一）；PRD F3（可取消集合/终止态）、F4（fail 原因）、§4.3（推送事件；
 * P1 基线修订 7→8：+chat.event 聊天实时下行，经需求方批准）。
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_CONFIG_TO_WIRE,
  AGENT_UP_FRAME,
  AssignSchema,
  CANCELABLE_STATUSES,
  COMPLETE_FRAME_TO_TASK_COLUMNS,
  CLOSE_CODE_SEMANTICS,
  CLOSE_CODES,
  FAIL_REASONS,
  KANBAN_LANES,
  LIMITS,
  StatusPatchSchema,
  StateProbeResponseSchema,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TERMINAL_STATUSES,
  USER_PUSH_EVENTS,
  canTransition,
  laneOf,
} from '@taskrelay/shared';
import { openDatabase } from '../../src/db/index.js';

/**
 * 独立重建：architecture §3 迁移主表逐行抄录（verifier 手抄，非复制 shared 源码）。
 * | pending | assigned / running(对账) / cancelled / done·failed(flush) |
 * | assigned | running(started) / pending(看门狗·supersession) / cancelled / done·failed(flush) |
 * | running | waiting_confirm / done / failed / cancelled / interrupted |
 * | waiting_confirm | running(答复) / done(问题作废) / failed / cancelled / interrupted |
 * | interrupted | running(对账恢复) / done·failed(flush) / pending(手动重排队) |
 * | done/failed | （终止态守卫：一律拒绝） |
 * | cancelled | pending(手动重排队——T-β 复活边，经需求方批准；其余守卫语义不变) |
 */
const SPEC_TRANSITIONS: Record<string, string[]> = {
  pending: ['assigned', 'running', 'cancelled', 'done', 'failed'],
  assigned: ['running', 'pending', 'cancelled', 'done', 'failed'],
  running: ['waiting_confirm', 'done', 'failed', 'cancelled', 'interrupted'],
  waiting_confirm: ['running', 'done', 'failed', 'cancelled', 'interrupted'],
  interrupted: ['running', 'done', 'failed', 'pending'],
  done: [],
  failed: [],
  cancelled: ['pending'],
};

const sortedSet = (xs: readonly string[]): string[] => [...xs].sort();

describe('A1 迁移主表对拍（architecture §3 ↔ shared TASK_TRANSITIONS）', () => {
  it('状态集合 = 文档 8 态；终止态/可取消集合与 PRD 一致', () => {
    expect(sortedSet(TASK_STATUSES)).toEqual(sortedSet(Object.keys(SPEC_TRANSITIONS)));
    expect(sortedSet(TERMINAL_STATUSES)).toEqual(['cancelled', 'done', 'failed']);
    // PRD F3：可取消集合 = pending/assigned/running/waiting_confirm
    expect(sortedSet(CANCELABLE_STATUSES)).toEqual(['assigned', 'pending', 'running', 'waiting_confirm']);
  });

  it('TASK_TRANSITIONS 与 §3 主表逐态完全一致（无多余、无缺失迁移）', () => {
    for (const status of Object.keys(SPEC_TRANSITIONS)) {
      expect(sortedSet(TASK_TRANSITIONS[status as keyof typeof TASK_TRANSITIONS]), `from=${status}`).toEqual(
        sortedSet(SPEC_TRANSITIONS[status]!),
      );
    }
  });

  it('canTransition：主表内全部合法、表外全部拒绝（8×8 全组合）', () => {
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        const legal = SPEC_TRANSITIONS[from]!.includes(to);
        expect(canTransition(from, to), `${from}->${to}`).toBe(legal);
      }
    }
  });

  it('终止态守卫：done/failed 无任何出边；cancelled 仅 pending 重排队复活边（T-β）', () => {
    expect(TASK_TRANSITIONS.done).toEqual([]);
    expect(TASK_TRANSITIONS.failed).toEqual([]);
    expect(TASK_TRANSITIONS.cancelled).toEqual(['pending']);
  });

  it('看板泳道映射 = PRD M8（待领/执行/待确认/交付/终止）且 partition 唯一', () => {
    expect(KANBAN_LANES.pending_claim).toEqual(['pending']);
    expect(sortedSet(KANBAN_LANES.executing)).toEqual(['assigned', 'running']);
    expect(KANBAN_LANES.waiting_confirm).toEqual(['waiting_confirm']);
    expect(KANBAN_LANES.delivered).toEqual(['done']);
    expect(sortedSet(KANBAN_LANES.terminated)).toEqual(['cancelled', 'failed', 'interrupted']);
    const seen = new Set<string>();
    for (const s of TASK_STATUSES) {
      const lane = laneOf(s);
      expect(seen.has(`${s}:${lane}`)).toBe(false);
      seen.add(`${s}:${lane}`);
      expect(KANBAN_LANES[lane]).toContain(s);
    }
  });
});

describe('A2 关闭码语义表（client-connection §6 / L5）', () => {
  it('5 个关闭码齐备且语义与文档一致', () => {
    expect(CLOSE_CODES.AUTH_INVALID).toBe(4401);
    expect(CLOSE_CODES.REVOKED).toBe(4403);
    expect(CLOSE_CODES.PROTOCOL_MISMATCH).toBe(4409);
    expect(CLOSE_CODES.SUPERSEDED).toBe(4410);
    expect(CLOSE_CODES.RATE_LIMITED).toBe(4429);
    // §6：4401=认证缺失/无效；4403=已吊销/无权；4409=协议版本不兼容；4410=被新连接取代；4429=限速
    expect(CLOSE_CODE_SEMANTICS[4401]).toContain('认证');
    expect(CLOSE_CODE_SEMANTICS[4403]).toContain('吊销');
    expect(CLOSE_CODE_SEMANTICS[4409]).toContain('协议');
    expect(CLOSE_CODE_SEMANTICS[4410]).toContain('取代');
    expect(CLOSE_CODE_SEMANTICS[4429]).toContain('限速');
  });
});

describe('A3 wire↔列映射（client-connection §6 / L4，shared 为单一事实源）', () => {
  it('COMPLETE_FRAME_TO_TASK_COLUMNS 的值全部是 tasks 表真实列，键全部是 complete 帧 wire 字段', () => {
    const hub = openDatabase(':memory:');
    try {
      const cols = (hub.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
      for (const [wire, column] of Object.entries(COMPLETE_FRAME_TO_TASK_COLUMNS)) {
        expect(cols, `column ${column} for wire ${wire}`).toContain(column);
        expect(wire).toMatch(/^[a-z_]+$/);
      }
      // 文档定案映射逐对核对：result→result_summary、cost_usd→cost_usd、model_usage→model_usage_json、
      // diff→diff_snapshot、commits→commits_json、session_id→session_id、num_turns→num_turns
      expect(COMPLETE_FRAME_TO_TASK_COLUMNS).toMatchObject({
        session_id: 'session_id',
        result: 'result_summary',
        cost_usd: 'cost_usd',
        model_usage: 'model_usage_json',
        num_turns: 'num_turns',
        diff: 'diff_snapshot',
        commits: 'commits_json',
      });
    } finally {
      hub.close();
    }
  });
});

describe('A4 命名统一与帧形状（client-connection §6 / L2；architecture §3 permission_mode 血统）', () => {
  it('AGENT_CONFIG_TO_WIRE：task_timeout_s→timeout_s；其余键同名', () => {
    expect(AGENT_CONFIG_TO_WIRE.task_timeout_s).toBe('timeout_s');
    // 配置键（cc §1.2）中除 task_timeout_s 外与 wire/DTO 同名
    for (const key of ['max_concurrency', 'allowed_workdirs', 'max_budget_usd', 'project_id']) {
      expect(AGENT_CONFIG_TO_WIRE[key]).toBeUndefined(); // 无映射 = 同名
    }
  });

  it('assign 帧：用 timeout_s（非 task_timeout_s），且不含 permission_mode（v2.2 定案：Agent 本地配置 only）', () => {
    const parsed = AssignSchema.safeParse({
      type: 'assign',
      task_id: 'T-1',
      prompt: 'p',
      workdir: '/w',
      timeout_s: 600,
      max_budget_usd: 2,
    });
    expect(parsed.success).toBe(true);
    const keys = Object.keys(AssignSchema.shape);
    expect(keys).toContain('timeout_s');
    expect(keys).not.toContain('task_timeout_s');
    expect(keys).not.toContain('permission_mode'); // 文档定案：assign 不携带 permission_mode
    // strict()：多余键（含 permission_mode）拒绝
    expect(
      AssignSchema.safeParse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w', permission_mode: 'bypass' }).success,
    ).toBe(false);
  });

  it('StatusPatch/StateProbe 用规范状态名（无 queued 漂移）', () => {
    const patchOpts = StatusPatchSchema.shape.status.options as readonly string[];
    for (const s of patchOpts) expect(TASK_STATUSES).toContain(s);
    expect(patchOpts).toContain('waiting_confirm');
    expect(patchOpts).not.toContain('queued');
    expect(StateProbeResponseSchema.safeParse({ public_id: 'T-1', status: 'waiting_confirm' }).success).toBe(true);
    expect(StateProbeResponseSchema.safeParse({ public_id: 'T-1', status: 'queued' }).success).toBe(false);
  });

  it('推送 9 事件名与 fail 原因枚举 = 文档清单（P1 +chat.event；T-79 乙 +task.live_diff，均经需求方批准）', () => {
    expect(sortedSet(USER_PUSH_EVENTS)).toEqual(
      sortedSet([
        'task.created',
        'task.status',
        'task.message',
        'task.event',
        'task.artifact',
        'task.live_diff',
        'agent.status',
        'schedule.fired',
        'chat.event',
      ]),
    );
    expect(sortedSet(FAIL_REASONS)).toEqual(
      sortedSet([
        'workdir_not_allowed',
        'workdir_dirty',
        'timeout',
        'idle_timeout',
        'budget_exceeded',
        'resume_not_found',
        'split_failed',
        'executor_error',
        'internal_error',
      ]),
    );
  });
});

describe('A6 ASK 上行帧通道（cc §4 时序 / arch §3 waiting_confirm 入口）', () => {
  it('[SPEC] AGENT_UP_FRAME 须含承载 ASK question+options 的上行帧（Hub 已实现 question handler，帧缺失=死代码+问答环断链）', () => {
    // cc §4 端到端时序：「Agent: 最终输出层解析——含 ASK→question+options→waiting_confirm（不发 complete）」；
    // arch §3 主表 waiting_confirm 入口=「最终输出层 ASK 确认（question 消息+options）」。
    // Hub gateway 存在 case 'question' 处理器，但 shared AGENT_UP_FRAME（cc §6 穷举清单）无此帧
    // → zod .strict() 直接丢弃 → 任何任务都无法经 WS 进入 waiting_confirm（问答环主流程断链）。
    const parsed = AGENT_UP_FRAME.safeParse({ type: 'question', task_id: 'T-1', content: '选哪个?', options: ['A', 'B'] });
    expect(parsed.success, 'question uplink frame must exist in AGENT_UP_FRAME').toBe(true);
  });
});

describe('A5 资源上限常量（architecture §6 / PRD F5：上传 ≤20MB）', () => {
  it('[SPEC] ATTACHMENT_MAX_BYTES = 20MB（20*1024*1024）', () => {
    // PRD F5「≤20MB」、client-connection §5「配额/20MB/魔数拒绝」、review-findings-v2「50MB→20MB 对齐参考平台」
    expect(LIMITS.ATTACHMENT_MAX_BYTES).toBe(20 * 1024 * 1024);
  });

  it('帧/批量/缓冲上限与文档一致（64KB 帧、50 条/帧、重组 ≤5MB、ticket 30s）', () => {
    expect(LIMITS.FRAME_MAX_BYTES).toBe(64 * 1024);
    expect(LIMITS.EVENT_BATCH_MAX).toBe(50);
    expect(LIMITS.REASSEMBLED_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(LIMITS.TICKET_TTL_S).toBe(30);
    expect(LIMITS.OFFLINE_AFTER_S).toBe(90);
    expect(LIMITS.GRACE_S).toBe(120);
  });
});