/**
 * 第三方独立验收测试——常量/枚举/关闭码/数值上限与文档逐条对齐。
 *
 * 来源：architecture §3/§4.2/§4.3/§6、client-connection §1.3-1.7/§6、PRD F3/F5。
 * 本文件把"文档字面量 → 实现常量"的核对机械化（防漂移），并在注释中记录
 * 已确认的命名分歧（不使测试失败：文档列举带"…"为非穷举示例，分歧在验收报告中裁定）。
 */
import { describe, expect, it } from 'vitest';
import * as shared from '../../src/index.js';
import {
  ARTIFACT_KINDS,
  CANCELABLE_STATUSES,
  CLOSE_CODES,
  CLOSE_CODE_SEMANTICS,
  EXECUTOR_TYPES,
  FAIL_REASONS,
  IGNORED_REASONS,
  INLINE_PREVIEW_MIMES,
  KANBAN_LANES,
  LIMITS,
  PERMISSION_MODES,
  PRIORITIES,
  PUBLIC_ID_RE,
  ROLES,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TERMINAL_STATUSES,
  USER_PUSH_EVENTS,
  AssignSchema,
  CreateTaskRequestSchema,
  PasswordPolicy,
} from '../../src/index.js';

describe('状态/终止/可取消常量（architecture §3 + PRD F3）', () => {
  it('TASK_STATUSES = 8 个规范状态名（无 in_progress 等旧名）', () => {
    expect([...TASK_STATUSES].sort()).toEqual([
      'assigned',
      'cancelled',
      'done',
      'failed',
      'interrupted',
      'pending',
      'running',
      'waiting_confirm',
    ]);
    expect(TASK_STATUSES).toHaveLength(8);
  });

  it('TERMINAL_STATUSES = done/failed/cancelled（终止守卫常量）', () => {
    expect([...TERMINAL_STATUSES].sort()).toEqual(['cancelled', 'done', 'failed']);
  });

  it('CANCELABLE_STATUSES = PRD F3 可取消集合', () => {
    expect([...CANCELABLE_STATUSES].sort()).toEqual(['assigned', 'pending', 'running', 'waiting_confirm']);
  });

  it('TASK_TRANSITIONS 键集合 = TASK_STATUSES（全状态有行；done/failed 空数组，cancelled 仅 pending 复活边）', () => {
    expect(Object.keys(TASK_TRANSITIONS).sort()).toEqual([...TASK_STATUSES].sort());
    expect(TASK_TRANSITIONS.done).toEqual([]);
    expect(TASK_TRANSITIONS.failed).toEqual([]);
    // T-β 修订（经需求方批准）：cancelled→pending 手动重排队复活边——其余终止态守卫语义不变
    expect(TASK_TRANSITIONS.cancelled).toEqual(['pending']);
  });

  it('KANBAN_LANES 五泳道（PRD F3 看板语义）', () => {
    expect(Object.keys(KANBAN_LANES)).toEqual(['pending_claim', 'executing', 'waiting_confirm', 'delivered', 'terminated']);
  });
});

describe('WS 关闭码（client-connection §6 语义表）', () => {
  it('五个关闭码字面值精确', () => {
    expect(CLOSE_CODES.AUTH_INVALID).toBe(4401);
    expect(CLOSE_CODES.REVOKED).toBe(4403);
    expect(CLOSE_CODES.PROTOCOL_MISMATCH).toBe(4409);
    expect(CLOSE_CODES.SUPERSEDED).toBe(4410);
    expect(CLOSE_CODES.RATE_LIMITED).toBe(4429);
    expect(Object.keys(CLOSE_CODES)).toHaveLength(5);
  });

  it('语义表覆盖全部关闭码且落在 4000-4999 应用区段', () => {
    for (const code of Object.values(CLOSE_CODES)) {
      expect(code).toBeGreaterThanOrEqual(4000);
      expect(code).toBeLessThanOrEqual(4999);
      expect(typeof CLOSE_CODE_SEMANTICS[code]).toBe('string');
      expect(CLOSE_CODE_SEMANTICS[code].length).toBeGreaterThan(0);
    }
    expect(Object.keys(CLOSE_CODE_SEMANTICS)).toHaveLength(5);
  });
});

describe('推送事件名与帧原因枚举', () => {
  it('USER_PUSH_EVENTS 恰好 9 个（统一命名；P1 +chat.event、T-79 乙 +task.live_diff，均经需求方批准）', () => {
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

  it('FAIL_REASONS 覆盖文档 §6 无歧义项；budget 命名分歧钉住（实现=budget_exceeded，文档字面=budget，报告 G6）', () => {
    for (const r of ['workdir_not_allowed', 'workdir_dirty', 'timeout', 'resume_not_found', 'split_failed']) {
      expect(FAIL_REASONS).toContain(r);
    }
    expect(FAIL_REASONS).toContain('budget_exceeded');
    expect(FAIL_REASONS).not.toContain('budget'); // 文档 §6 列举以"…"结尾属示例性；分歧记录报告
    // 实现全集钉住（漂移锁；T-102 +idle_timeout 活性熔断，经需求方批准）：
    expect([...FAIL_REASONS]).toEqual([
      'workdir_not_allowed',
      'workdir_dirty',
      'timeout',
      'idle_timeout',
      'budget_exceeded',
      'resume_not_found',
      'split_failed',
      'executor_error',
      'internal_error',
    ]);
  });

  it('IGNORED_REASONS 覆盖 §1.5 重复 assign 两种情形 + unknown_task', () => {
    expect([...IGNORED_REASONS].sort()).toEqual(['already_running', 'terminal_state', 'unknown_task']);
  });
});

describe('配置枚举（client-connection §1.2 / PRD F2/F5）', () => {
  it('PERMISSION_MODES 三选一且大小写与配置样例一致（dontAsk 驼峰）', () => {
    expect([...PERMISSION_MODES]).toEqual(['bypass', 'dontAsk', 'acceptEdits']);
  });

  it('EXECUTOR_TYPES v1 仅 claude', () => {
    expect([...EXECUTOR_TYPES]).toEqual(['claude']);
  });

  it('ARTIFACT_KINDS 覆盖 PRD F5 三类 + other + effect（Agent 可视化验收效果图回传）；内联预览白名单 = png/jpeg/webp/gif', () => {
    expect([...ARTIFACT_KINDS].sort()).toEqual(['document', 'effect', 'html', 'other', 'screenshot']);
    expect([...INLINE_PREVIEW_MIMES].sort()).toEqual(['image/gif', 'image/jpeg', 'image/png', 'image/webp']);
  });

  it('PRIORITIES/ROLES 钉住', () => {
    expect([...PRIORITIES].sort()).toEqual(['high', 'low', 'medium', 'urgent']);
    expect([...ROLES].sort()).toEqual(['admin', 'user']);
  });

  it('PasswordPolicy = {MIN:10, MAX:128}', () => {
    expect(PasswordPolicy.MIN).toBe(10);
    expect(PasswordPolicy.MAX).toBe(128);
  });
});

describe('LIMITS 数值上限与文档对齐', () => {
  it('逐项核对（注释标注文档出处）', () => {
    expect(LIMITS.FRAME_MAX_BYTES).toBe(64 * 1024); // §1.6 分帧 ≤64KB
    expect(LIMITS.EVENT_BATCH_MAX).toBe(50); // §1.5/§1.6 ≤50 条/帧
    expect(LIMITS.REASSEMBLED_MAX_BYTES).toBe(5 * 1024 * 1024); // §6 重组 ≤5MB
    expect(LIMITS.TASK_BUFFER_MAX).toBe(10_000); // §1.4 缓冲 ≤10k
    expect(LIMITS.TICKET_TTL_S).toBe(30); // §6 ticket 30s
    expect(LIMITS.PONG_DEAD_CYCLES).toBe(3); // §1.3 连续 3 周期无 pong 判死
    expect(LIMITS.OFFLINE_AFTER_S).toBe(90); // §1.3 last_seen>90s offline
    expect(LIMITS.GRACE_S).toBe(120); // §1.3 grace 120s
    expect(LIMITS.CANCEL_PROBE_S).toBe(10); // §1.7 取消探针 10s
    expect(LIMITS.ATTACHMENT_MAX_BYTES).toBe(20 * 1024 * 1024); // PRD F5 ≤20MB（修正转录：20*65536=1.25MB 非 20MB；与 tp-shared-conformance 对齐）
    // G8 闭环：§1.3 WS ping=30s 与 §1.7 轮询 heartbeat=60s 已拆分为两个常量
    expect(LIMITS.HEARTBEAT_S).toBe(30);
    expect(LIMITS.POLL_HEARTBEAT_S).toBe(60);
  });

  it('PUBLIC_ID_RE 形状 T-数字（人读编号）', () => {
    expect(PUBLIC_ID_RE.source).toBe('^T-[0-9]{1,9}$');
  });
});

describe('timeout_s 命名统一（client-connection §6）', () => {
  it('wire/DTO 字段名 = timeout_s；未混入配置键 task_timeout_s', () => {
    expect('timeout_s' in AssignSchema.shape).toBe(true);
    expect('timeout_s' in CreateTaskRequestSchema.shape).toBe(true);
    expect('task_timeout_s' in AssignSchema.shape).toBe(false);
    expect('task_timeout_s' in CreateTaskRequestSchema.shape).toBe(false);
    // 记录（G5）：配置键 task_timeout_s → timeout_s 的映射注释未在 shared schema 中注明
  });
});

describe('文档 §6 交付清单：具名导出存在性（机械核对）', () => {
  const REQUIRED_EXPORTS = [
    // 迁移主表 + 守卫
    'TASK_TRANSITIONS', 'TERMINAL_STATUSES', 'CANCELABLE_STATUSES', 'TASK_STATUSES', 'KANBAN_LANES',
    'canTransition', 'nextStatuses', 'isTerminal', 'canCancel', 'laneOf',
    // WS 帧穷举
    'AGENT_UP_FRAME', 'AGENT_DOWN_FRAME', 'HelloSchema', 'HelloOkSchema', 'AssignSchema', 'CancelSchema',
    'AnswerSchema', 'PongSchema', 'ReconcileRejectSchema', 'StartedSchema', 'EventBatchSchema',
    'CompleteSchema', 'FailSchema', 'CancelledAckSchema', 'IgnoredSchema', 'PingSchema', 'AgentReadySchema',
    'FlushDoneSchema', 'ReconcileFrameSchema',
    // 关闭码
    'CLOSE_CODES', 'CLOSE_CODE_SEMANTICS',
    // 轮询降级 DTO（已交付部分）
    'HeartbeatResponseSchema', 'TaskListItemSchema', 'StateProbeResponseSchema', 'ClaimRequestSchema',
    'StatusPatchSchema', 'MessagePostSchema', 'FollowupsRequestSchema', 'ReconcileRequestSchema',
    // 用户推送
    'USER_PUSH', 'USER_PUSH_EVENTS',
    // 标记行
    'parseMarkers', 'MarkerStreamScanner', 'resolveOutcome',
    // 枚举与上限
    'FAIL_REASONS', 'IGNORED_REASONS', 'PERMISSION_MODES', 'EXECUTOR_TYPES', 'LIMITS', 'PUBLIC_ID_RE',
    // API DTO
    'CreateTaskRequestSchema', 'FollowupsRequestSchema', 'MessagePostSchema', 'ScheduleRequestSchema',
    'WechatBindSchema',
  ];

  it('所有文档点名的导出均存在于包表面', () => {
    for (const name of REQUIRED_EXPORTS) {
      expect(name in shared, name).toBe(true);
    }
  });

  it('缺口闭环核对：context/artifact sha256/消息列表 DTO 导出已存在（G1-G3 修复）', () => {
    for (const name of ['ContextResponseSchema', 'ArtifactMetaSchema', 'MessagesResponseSchema', 'MessageSummarySchema']) {
      expect(name in shared, name).toBe(true);
    }
    expect('sha256' in (shared.ArtifactMetaSchema as { shape: Record<string, unknown> }).shape).toBe(true);
    expect('title' in (shared.ArtifactMetaSchema as { shape: Record<string, unknown> }).shape).toBe(true);
    expect('kind' in (shared.ArtifactMetaSchema as { shape: Record<string, unknown> }).shape).toBe(true);
  });
});