/**
 * TaskRelay shared 常量——docs/architecture.md §3/§6 与 docs/client-connection.md 的单一事实源。
 * 字面量联合类型（非 enum），zod schema 由此派生。
 */

export const TASK_STATUSES = [
  'pending',
  'assigned',
  'running',
  'waiting_confirm',
  'done',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_STATUSES = ['done', 'failed', 'cancelled'] as const;
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

/** 可取消集合（PRD F3） */
export const CANCELABLE_STATUSES = ['pending', 'assigned', 'running', 'waiting_confirm'] as const;

/** 迁移主表（architecture §3 v2.2 全枚举；state-machine.test.ts 为防漂移锁） */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ['assigned', 'running', 'cancelled', 'done', 'failed'],
  assigned: ['running', 'pending', 'cancelled', 'done', 'failed'],
  running: ['waiting_confirm', 'done', 'failed', 'cancelled', 'interrupted'],
  waiting_confirm: ['running', 'done', 'failed', 'cancelled', 'interrupted'],
  interrupted: ['running', 'done', 'failed', 'pending'],
  done: [],
  failed: [],
  cancelled: [],
};

/** 看板泳道 ↔ 状态映射（consistency 审计 M8） */
export const KANBAN_LANES = {
  pending_claim: ['pending'],
  executing: ['assigned', 'running'],
  waiting_confirm: ['waiting_confirm'],
  delivered: ['done'],
  terminated: ['failed', 'cancelled', 'interrupted'],
} as const satisfies Record<string, readonly TaskStatus[]>;
export type KanbanLane = keyof typeof KANBAN_LANES;

/** WS 关闭码（client-connection §6 语义表） */
export const CLOSE_CODES = {
  AUTH_INVALID: 4401,
  REVOKED: 4403,
  PROTOCOL_MISMATCH: 4409,
  SUPERSEDED: 4410,
  RATE_LIMITED: 4429,
} as const;
export const CLOSE_CODE_SEMANTICS: Readonly<Record<number, string>> = {
  [CLOSE_CODES.AUTH_INVALID]: '认证缺失/无效（停重连，配置错误须人工介入）',
  [CLOSE_CODES.REVOKED]: '已吊销/无权',
  [CLOSE_CODES.PROTOCOL_MISMATCH]: '协议版本不兼容',
  [CLOSE_CODES.SUPERSEDED]: '被新连接取代（败者优雅退出，杜绝互踢）',
  [CLOSE_CODES.RATE_LIMITED]: '限速',
};

/** 用户 WS 推送事件名（统一 7 个） */
export const USER_PUSH_EVENTS = [
  'task.created',
  'task.status',
  'task.message',
  'task.event',
  'task.artifact',
  'agent.status',
  'schedule.fired',
] as const;
export type UserPushEventType = (typeof USER_PUSH_EVENTS)[number];

/** fail 帧原因枚举 */
export const FAIL_REASONS = [
  'workdir_not_allowed',
  'workdir_dirty',
  'timeout',
  'budget_exceeded',
  'resume_not_found',
  'split_failed',
  'executor_error',
  'internal_error',
] as const;
export type FailReason = (typeof FAIL_REASONS)[number];

/** ignored 帧原因枚举 */
export const IGNORED_REASONS = ['already_running', 'terminal_state', 'unknown_task'] as const;
export type IgnoredReason = (typeof IGNORED_REASONS)[number];

export const PERMISSION_MODES = ['bypass', 'dontAsk', 'acceptEdits'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const EXECUTOR_TYPES = ['claude'] as const;
export type ExecutorType = (typeof EXECUTOR_TYPES)[number];

/** 产物类型：screenshot=用户随任务上传的参考截图；effect=Agent 可视化验收回传的效果图；document/html/other=PRD F5 通用产物 */
export const ARTIFACT_KINDS = ['screenshot', 'effect', 'document', 'html', 'other'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/**
 * 系统通知类型（通知中心模块）：任务关键状态事件 → 用户通知。
 * 用户 WS 推送事件钉死 7 个（doc-alignment 漂移锁），通知实时性由既有
 * task.status / task.message 帧驱动 Web 端 REST 校准刷新，不新增推送帧。
 */
export const NOTIFICATION_TYPES = ['task_done', 'task_failed', 'task_waiting_confirm'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** 可内联预览的 mime（其余一律 attachment，security H4） */
export const INLINE_PREVIEW_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const ROLES = ['admin', 'user'] as const;
export type UserRole = (typeof ROLES)[number];

/** 协议/资源数值上限（client-connection §1.6/§1.7、security S-M5） */
export const LIMITS = {
  FRAME_MAX_BYTES: 65_536,
  EVENT_BATCH_MAX: 50,
  REASSEMBLED_MAX_BYTES: 5 * 1024 * 1024,
  TASK_BUFFER_MAX: 10_000,
  TICKET_TTL_S: 30,
  /** WS 主通道 ping 间隔（client-connection §1.3） */
  HEARTBEAT_S: 30,
  /** 轮询降级模式 heartbeat 间隔（§1.7，v8 借鉴）——与 WS ping 拆分（验收 G8） */
  POLL_HEARTBEAT_S: 60,
  PONG_DEAD_CYCLES: 3,
  OFFLINE_AFTER_S: 90,
  GRACE_S: 120,
  POLL_INTERVAL_S: 30,
  CANCEL_PROBE_S: 10,
  ATTACHMENT_MAX_BYTES: 20 * 1024 * 1024,
  JWT_TTL_S: 7 * 24 * 3600,
} as const;

export const TITLE_MAX = 500;
export const TEXT_MAX = 65_536;
export const DIFF_MAX = 1 * 1024 * 1024;
export const OPTION_MAX_LEN = 300;
export const SPLITS_MAX = 8;
export const OPTIONS_MIN = 2;
export const OPTIONS_MAX = 8;

export const PasswordPolicy = { MIN: 10, MAX: 128 } as const;

/** 人读任务编号（参考平台 T-xxxx 借鉴） */
export const PUBLIC_ID_RE = /^T-[0-9]{1,9}$/;

/**
 * Agent 配置键 → wire/DTO 字段映射（client-connection §6 命名统一，验收 G5）。
 * 配置用 task_timeout_s，wire/DTO 用 timeout_s；其余键同名。
 */
export const AGENT_CONFIG_TO_WIRE: Readonly<Record<string, string>> = {
  task_timeout_s: 'timeout_s',
};