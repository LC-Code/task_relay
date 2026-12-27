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

/** 用户 WS 推送事件名（统一 9 个：P1 起新增 chat.event——聊天消息实时下行；
 *  T-79 乙新增 task.live_diff——执行中实时 diff 快照下行，均经需求方批准；
 *  REST 轮询/任务行快照降级为断线重连兜底） */
export const USER_PUSH_EVENTS = [
  'task.created',
  'task.status',
  'task.message',
  'task.event',
  'task.artifact',
  'task.live_diff',
  'agent.status',
  'schedule.fired',
  'chat.event',
] as const;
export type UserPushEventType = (typeof USER_PUSH_EVENTS)[number];

/** fail 帧原因枚举（idle_timeout=T-102 活性熔断：持续静默超 idle_timeout_s 的卡死熔断，
 *  与 timeout（墙钟兜底截断）语义分离——前者=执行器失联，后者=任务体量超限） */
export const FAIL_REASONS = [
  'workdir_not_allowed',
  'workdir_dirty',
  'timeout',
  'idle_timeout',
  'budget_exceeded',
  'resume_not_found',
  'split_failed',
  'executor_error',
  'internal_error',
] as const;
export type FailReason = (typeof FAIL_REASONS)[number];

/* ---------- 超时双轨（T-102：活性熔断 + 墙钟兜底） ---------- */

/** 活性熔断缺省阈值（秒）：agent 配置 idle_timeout_s 缺省值——距最近一条 SDK 消息
 *  （文本/tool_use/tool_result/stream_event 任一）持续静默超过该时长才熔断；
 *  活跃推进的任务永不误杀。 */
export const DEFAULT_IDLE_TIMEOUT_S = 600;
/** 墙钟兜底缺省（秒）：timeout_s 未设置（任务行 NULL / 帧缺省）时的平台缺省上限——
 *  防空转死循环（活性熔断管卡死，墙钟管「一直活跃但永不结束」）；原安装器缺省 3600 放大为 6h。 */
export const WALL_CLOCK_FALLBACK_S = 6 * 3600;
/** 对话线程回合内工具活动帧最小发送间隔（毫秒，节流下限）：仅工具名+单行摘要，最新态语义 */
export const CHAT_TOOL_ACTIVITY_MIN_INTERVAL_MS = 10_000;
/** waiting_confirm 等待提醒缺省阈值（秒，Hub 可经 HUB_WAITING_REMIND_S 覆盖）：
 *  任务停留 waiting_confirm 超过该时长 → 经 chat_progress 管道向绑定会话推一条
 *  「任务还在等你确认」系统提醒；只提醒不熔断，每轮 waiting 仅提醒一次。 */
export const WAITING_REMIND_DEFAULT_S = 24 * 3600;
/** 等待确认提醒内容标记前缀（chat_messages kind=task_progress 行识别用）：
 *  「每轮 waiting 仅提醒一次」判定 = 本轮 question 之后是否已有携带该前缀的进度行 */
export const WAITING_REMIND_MARKER = '【等待确认提醒】';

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

/** 聊天消息类别：message=常规对话；summarize_request=总结请求（元回合）；summary=总结结果（元回合）；
 *  task_progress=任务进度（T-γ：任务线程向伴随会话回传的里程碑/收尾消息，role=system 纯下行，
 *  不触发 chat_assign 回合、不占会话 busy）；tool_activity=对话线程回合内工具活动快照（T-102：
 *  仅经 chat.event 实时下行的合成行，**永不落库**——REST 响应不含该 kind，回合结束由前端清除；
 *  id=-(回合 message_id) 合成负数 id，tool 列携工具名、content 携单行摘要）；
 *  question=Agent 待确认提问（T-116：回合末 TASK_RELAY_ASK 标记解析产物——role=agent 落库行，
 *  options_json 携选项数组 JSON（无选项 null → 前端「（等待输入答复）」提示）；用户答复走普通
 *  消息上行接续回合，已答复态由前端按「其后存在用户消息」派生，不另立状态列）；
 *  session_read=已读游标推进合成行（T-126：已读上报成功后 Hub 经 chat.event 下行的**不落库**
 *  合成行——id=-(会话 id) 合成负数 id，role=system，content 单行说明；账号全部在线端据此
 *  实时清零该会话未读徽标，跨端无滞后；REST 响应不含该 kind） */
export const CHAT_MESSAGE_KINDS = ['message', 'summarize_request', 'summary', 'task_progress', 'tool_activity', 'question', 'session_read'] as const;
export type ChatMessageKind = (typeof CHAT_MESSAGE_KINDS)[number];

/** 聊天消息回合状态：pending=等待 Agent 回复；replied=已回复；failed=失败（error 列存原因）；
 *  cancelled=回合被人类中断（T-137：chat_cancel 帧终止当前回合——用户行置 cancelled，Agent 已产出的
 *  不完整回复以 agent 行 status=cancelled 保留原文标记，页面折叠展示） */
export const CHAT_TURN_STATUSES = ['pending', 'replied', 'failed', 'cancelled'] as const;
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
/** 会话列表关键字检索（T-81）：q 参数最大长度（超长 400 invalid_request，防全表 LIKE 滥用） */
export const CHAT_SEARCH_Q_MAX = 100;
/** 内容命中片段长度（命中窗口截断，前端「命中：…」行展示） */
export const CHAT_SEARCH_SNIPPET_MAX = 80;

/* ---------- 任务进度进伴随会话（T-γ：chat_progress 帧 + task_progress 消息） ---------- */

/** 任务进度里程碑（chat_messages.milestone / chat_progress.milestone）：固定事件标识——
 *  started=开始执行（runner 回传）；complete/failed/cancelled=终态收尾（hub 生命周期落库，
 *  时序保证：收尾消息先落库、会话后转 converted）。内容里程碑（探索完成/方案定稿/实现完成/
 *  测试通过/准备提交/遇到阻塞）由 agent 以 CHAT_PROGRESS: <一句话> 标记行自述，不占枚举。 */
export const CHAT_MILESTONES = ['started', 'complete', 'failed', 'cancelled'] as const;
export type ChatMilestone = (typeof CHAT_MILESTONES)[number];

/** 单条进度消息内容上限（一句话级别；CHAT_PROGRESS 标记行解析层与 chat_progress 帧同源） */
export const CHAT_PROGRESS_MAX_LEN = 300;

/* ---------- 执行中用户指令注入（T-δ：判定确认 → task_inject 帧 → 回合边界注入） ---------- */

/** 用户消息注入生命周期（chat_messages.inject_state，仅伴随会话绑定非终态任务期间的用户行携带）：
 *  judging=判定回合进行中（chat-runner 只读判定）→ confirm=判定完成待人工确认（注入/忽略按钮）
 *  → queued=已确认注入排队（task_inject 下发，等 agent ack）→ injected=已写入任务 CLI 会话 /
 *  dropped=已丢弃（任务终态取消/执行侧不可注入/判定失败）；ignored=用户选择忽略（仅留会话） */
export const CHAT_INJECT_STATES = ['judging', 'confirm', 'queued', 'injected', 'dropped', 'ignored'] as const;
export type ChatInjectState = (typeof CHAT_INJECT_STATES)[number];

/** 判定回合意图分类（chat_messages.verdict_json.verdict；unclear=解析失败兜底——仍交人工确认） */
export const CHAT_INJECT_VERDICTS = ['task_instruction', 'task_question', 'irrelevant', 'unclear'] as const;
export type ChatInjectVerdictKind = (typeof CHAT_INJECT_VERDICTS)[number];

/** 单任务待注入（queued）上限：超出拒绝确认（频控，防排队注入堆积） */
export const TASK_INJECT_PENDING_MAX = 5;

/** task_inject_ack.state 枚举（Agent→Hub 注入状态回执）：queued=已持有待写入（等待回合边界/
 *  下一轮 run）；injected=已写入任务 CLI 会话 stdin；dropped=不可注入（无活动执行/写入失败） */
export const TASK_INJECT_ACK_STATES = ['queued', 'injected', 'dropped'] as const;
export type TaskInjectAckState = (typeof TASK_INJECT_ACK_STATES)[number];
/** agent 上报进度条数 hub 兜底上限（纪律块约定全任务约 5-15 条；超出丢弃不落库防刷屏；
 *  hub 侧固定事件（4-5 条/轮）不计入该配额——状态机驱动无滥用向量） */
export const CHAT_PROGRESS_MAX_PER_TASK = 30;

/* ---------- Agent 升级通道与取消回滚（docs/agent-upgrade.md §5-§10，二期） ---------- */

/** Agent 能力声明（hello.caps 可选字段的已知取值）：hub 以 caps 判定「可推送升级 / 仅手动」——
 *  机器判定靠能力声明，不靠版本算术（版本只用于排序与展示，§5）。旧 agent 无此字段 → 手动路径。
 *  inject=执行中指令注入（T-δ task_inject 帧识别与 stdin 写入；hub 对无此 cap 的 agent 拒绝
 *  注入确认 inject_unsupported——旧 agent 帧被安全忽略，注入会永卡 queued，须前置拒绝）。
 *  cache_clear=附件缓存清除（T-113 cache_clear/cache_cleared 帧；hub 对无此 cap 的 agent 拒绝
 *  cache_clear_unsupported——旧 agent 无缓存模块，帧被安全忽略但 ack 永不会回，须前置拒绝）。
 *  managed=Manager 托管形态（T-136：agent 进程由机器级 taskrelay-manager spawn——worker 环境注入
 *  TASKRELAY_MANAGER=1 时声明；hub 只持久化透出，Agents 页据此渲染「Manager 托管/独立运行」徽章。
 *  纯展示语义：hub 不以该 cap 做任何行为分支；旧 agent 无此标记 → web 缺省显示「独立运行」）。
 *  chat_cancel=聊天回合中断（T-137 chat_cancel/chat_cancelled 帧；hub 对无此 cap 的 agent 拒绝
 *  cancel_unsupported 且 web 隐藏中断按钮——旧 agent 帧被安全忽略但回合同步取消不会发生，
 *  须前置拒绝防半态：用户行已 cancelled 而 agent 仍在跑）。 */
export const AGENT_CAPS = ['upgrade', 'inject', 'cache_clear', 'managed', 'chat_cancel'] as const;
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

/* ---------- 执行中实时 diff（T-79 乙：task_live_diff 帧 + tasks.live_diff 列） ---------- */

/** 实时 diff 单帧内容封顶（字节）：超出截断 + truncated=true 标注（完整变更以终态 diff_snapshot 为准） */
export const LIVE_DIFF_MAX_BYTES = 64 * 1024;
/** 实时 diff 最小发送间隔（毫秒，节流下限）：agent 周期快照间隔 ≥ 该值，且内容有变化才发——
 *  语义为「最新态」非事件流水，Hub 只存最新快照（tasks.live_diff 列覆盖式更新） */
export const LIVE_DIFF_MIN_INTERVAL_MS = 10_000;
/** 实时 diff 文件清单元数据条目上限（T-98 帧瘦身）：64KB diff 全文按 `diff --git` 切分的文件数
 *  理论上远低于该值（单文件至少含 4 行头/hunk），仅作帧形状防御性封顶 */
export const LIVE_DIFF_FILES_MAX = 200;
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