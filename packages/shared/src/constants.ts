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

/** 迁移主表（architecture §3 v2.2 全枚举；state-machine.test.ts 为防漂移锁）。
 *  cancelled→pending = 手动重排队复活边（T-β 伴随频道模型）：cancelled 任务可「重新排队」回
 *  pending 重跑；cancelled 仍属 TERMINAL_STATUSES（守卫语义不变：终止态后消息/状态写入照旧
 *  拒绝，唯重排队路径放行） */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ['assigned', 'running', 'cancelled', 'done', 'failed'],
  assigned: ['running', 'pending', 'cancelled', 'done', 'failed'],
  running: ['waiting_confirm', 'done', 'failed', 'cancelled', 'interrupted'],
  waiting_confirm: ['running', 'done', 'failed', 'cancelled', 'interrupted'],
  interrupted: ['running', 'done', 'failed', 'pending'],
  done: [],
  failed: [],
  cancelled: ['pending'],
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

/** 用户 WS 推送事件名（统一 8 个：P1 起新增 chat.event——聊天消息实时下行，
 *  REST 轮询降级为断线重连兜底；协议基线修订经需求方批准） */
export const USER_PUSH_EVENTS = [
  'task.created',
  'task.status',
  'task.message',
  'task.event',
  'task.artifact',
  'agent.status',
  'schedule.fired',
  'chat.event',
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

/* ---------- 需求沟通聊天（创建任务前与 Agent 澄清需求；独立于任务状态机） ---------- */

/** 聊天会话状态（T-β 全生命周期伴随频道）：active=活跃（未绑定=永活可转化；
 *  绑定任务存续期=伴随频道，可继续沟通补充需求）；converted=已转化（绑定任务 done/failed 后
 *  归档，只读+「接续任务」入口）；closed=已结束（人工弃置，只读，无转化入口） */
export const CHAT_SESSION_STATUSES = ['active', 'converted', 'closed'] as const;
export type ChatSessionStatus = (typeof CHAT_SESSION_STATUSES)[number];

/** 聊天消息角色 */
export const CHAT_ROLES = ['user', 'agent', 'system'] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];

/** 聊天消息类别：message=常规对话；summarize_request=总结请求（元回合）；summary=总结结果（元回合） */
export const CHAT_MESSAGE_KINDS = ['message', 'summarize_request', 'summary'] as const;
export type ChatMessageKind = (typeof CHAT_MESSAGE_KINDS)[number];

/** 聊天消息回合状态：pending=等待 Agent 回复；replied=已回复；failed=失败（error 列存原因） */
export const CHAT_TURN_STATUSES = ['pending', 'replied', 'failed'] as const;
export type ChatTurnStatus = (typeof CHAT_TURN_STATUSES)[number];

/** chat_fail 帧原因枚举 */
export const CHAT_FAIL_REASONS = ['timeout', 'executor_error', 'workdir_not_allowed', 'busy'] as const;
export type ChatFailReason = (typeof CHAT_FAIL_REASONS)[number];

/** 单条聊天消息内容上限 */
export const CHAT_TEXT_MAX = 10_000;
/** 单条聊天消息图片附件上限（超限 400；图片经 POST /api/uploads 预上传后以 image_ids 引用） */
export const CHAT_IMAGE_MAX_PER_MSG = 3;
/** 聊天图片单张大小上限（字节；引用时校验 uploads.size，超限 400 image_too_large。
 *  上传端点本身沿用 LIMITS.ATTACHMENT_MAX_BYTES=20MB 通用上限，聊天语义在引用处收紧） */
export const CHAT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** 聊天回合 Agent 执行超时（秒，chat_assign.timeout_s 下发）；Hub 懒过期宽限 = 该值 + 60s */
export const CHAT_TIMEOUT_S = 300;
/** 每用户活跃聊天会话上限（防孤儿会话堆积） */
export const CHAT_SESSION_CAP = 20;
/** 单会话消息条数上限（超出拒发，防单会话无限膨胀） */
export const CHAT_MESSAGE_CAP = 500;
/** 需求沟通记录烘入 assign prompt：最多消息条数与单条截断 */
export const CHAT_CONTEXT_MAX_MESSAGES = 20;
export const CHAT_CONTEXT_MSG_MAX = 500;
/** 总结回合转写注入：最多消息条数与单条截断（转写直入 prompt，不依赖 resume——CLI 会话丢失不失真） */
export const CHAT_SUMMARY_TRANSCRIPT_MESSAGES = 40;
export const CHAT_SUMMARY_TRANSCRIPT_MSG_MAX = 1000;
/** 聊天回合懒过期宽限（秒）：Agent 执行超时 + 60s 余量；Hub 无定时器，读取/新发时按 created_at 判定 */
export const CHAT_EXPIRE_S = CHAT_TIMEOUT_S + 60;
/** 会话列表项预览文本截断（最近一条对话消息内容，纯文本单行化） */
export const CHAT_SESSION_PREVIEW_MAX = 80;
/** 会话列表返回条数上限（按 active 优先 + updated_at 倒序） */
export const CHAT_SESSION_LIST_LIMIT = 100;

/* ---------- Agent 升级通道与取消回滚（docs/agent-upgrade.md §5-§10，二期） ---------- */

/** Agent 能力声明（hello.caps 可选字段的已知取值）：hub 以 caps 判定「可推送升级 / 仅手动」——
 *  机器判定靠能力声明，不靠版本算术（版本只用于排序与展示，§5）。旧 agent 无此字段 → 手动路径。 */
export const AGENT_CAPS = ['upgrade'] as const;
export type AgentCap = (typeof AGENT_CAPS)[number];

/** 推送升级失败阶段（upgrade_failed.stage，§6 帧表）：download/sha256 校验/换包/依赖/任务回滚/监督器重启 */
export const UPGRADE_FAILED_STAGES = ['download', 'verify', 'swap', 'deps', 'rollback', 'restart'] as const;
export type UpgradeFailedStage = (typeof UPGRADE_FAILED_STAGES)[number];

/** agents.upgrade_state 列值（§4 徽章驱动 / §6 流程）：NULL = 无推送进行中；
 *  pushed=已下发（upgrade 帧已发）；accepted=已受理（drain 开始）；draining=等待在跑工作完成（deferred）；
 *  done=升级完成待重连；failed=升级失败（upgrade_state_json 存 stage/error）。 */
export const AGENT_UPGRADE_STATES = ['pushed', 'accepted', 'draining', 'done', 'failed'] as const;
export type AgentUpgradeState = (typeof AGENT_UPGRADE_STATES)[number];

/** 推送进行中状态集：hub 派发候选排除（§10 drain 门禁「停领新活」）判定用 */
export const UPGRADE_INFLIGHT_STATES: readonly AgentUpgradeState[] = ['pushed', 'accepted', 'draining'];

export const PERMISSION_MODES = ['bypass', 'dontAsk', 'acceptEdits'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const EXECUTOR_TYPES = ['claude'] as const;
export type ExecutorType = (typeof EXECUTOR_TYPES)[number];

/** 产物类型：screenshot=用户随任务上传的参考截图；effect=Agent 可视化验收回传的效果图；document/html/other=PRD F5 通用产物 */
export const ARTIFACT_KINDS = ['screenshot', 'effect', 'document', 'html', 'other'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/**
 * 系统通知类型（通知中心模块）：任务关键状态事件 → 用户通知。
 * 无通知专用推送帧，通知实时性由既有 task.status / task.message 帧驱动
 * Web 端 REST 校准刷新（chat.event 属聊天通道，与通知无关）。
 */
export const NOTIFICATION_TYPES = ['task_done', 'task_failed', 'task_waiting_confirm'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** 可内联预览的 mime（其余一律 attachment，security H4） */
export const INLINE_PREVIEW_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

/** assign 帧任务附件下发 mime 白名单 = 内联预览四类位图 + SVG 线框（需求沟通定稿/草稿转存，
 *  Agent 下载后 Read 源码对照）。SVG 不入 INLINE_PREVIEW_MIMES：任务详情保持 attachment
 *  下载（不 <img> 内联），直接打开的脚本风险由净化（拒 <script）+ 下载路由 CSP sandbox 兜底。 */
export const TASK_ATTACHMENT_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'] as const;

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