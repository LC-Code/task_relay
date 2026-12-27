import { z } from 'zod';
import {
  ARTIFACT_KINDS,
  CHAT_FAIL_REASONS,
  CHAT_IMAGE_MAX_PER_MSG,
  CHAT_MILESTONES,
  CHAT_PROGRESS_MAX_LEN,
  CHAT_TEXT_MAX,
  EXECUTOR_TYPES,
  FAIL_REASONS,
  IGNORED_REASONS,
  LIMITS,
  LIVE_DIFF_FILES_MAX,
  LIVE_DIFF_MAX_BYTES,
  OPTION_MAX_LEN,
  OPTIONS_MAX,
  PRIORITIES,
  PUBLIC_ID_RE,
  TASK_INJECT_ACK_STATES,
  TASK_STATUSES,
  TEXT_MAX,
  DIFF_MAX,
  PERMISSION_MODES,
  UPGRADE_FAILED_STAGES,
} from './constants.js';
import { ChatImageAttachmentSchema, ChatMessageSchema, LiveDiffFileSchema } from './dto.js';

/**
 * WS/轮询协议 schema（client-connection.md §1.3-1.7/§6 的单一事实源）。
 * 全部 .strict()（拒绝多余键，security M3）。
 */

export const PublicId = z.string().regex(PUBLIC_ID_RE);
export const TaskStatusEnum = z.enum(TASK_STATUSES);
export const EventTypeEnum = z.enum(['text', 'tool_use', 'tool_result', 'gap', 'status']);

/* ---------- Agent 上行载荷（hello 无 type，帧联合处合并） ---------- */

/** hello 载荷（无 type；帧联合处合并 type）。HelloSchema 为契约别名（测试/文档引用名） */
export const HelloSchema = z
  .object({
    protocol: z.number().int().min(1),
    hostname: z.string().min(1).max(255),
    version: z.string().min(1).max(50),
    project_id: z.number().int().min(0),
    allowed_workdirs: z.array(z.string().min(1).max(4096)).max(64),
    max_concurrency: z.number().int().min(1).max(8),
    running_tasks: z.array(PublicId).max(1000),
    completed_pending: z.array(PublicId).max(1000),
    /** 能力声明（docs/agent-upgrade.md §5）：新 agent 携带（如 ["upgrade"]）声明可推送升级；旧 agent 无此字段。
     *  宽松字符串上限（前向兼容未来 cap），hub 以 includes 判定；可选字段对旧 agent 向后兼容。 */
    caps: z.array(z.string().min(1).max(32)).max(16).optional(),
  })
  .strict();

/* ---------- Agent 上行帧（含 type） ---------- */

export const StartedSchema = z
  .object({
    type: z.literal('started'),
    task_id: PublicId,
    session_id: z.string().min(1).max(64),
    permission_mode: z.enum(PERMISSION_MODES).optional(), // N5 审计快照上报
  })
  .strict();

export const EventBatchSchema = z
  .object({
    type: z.literal('event_batch'),
    task_id: PublicId,
    events: z
      .array(
        z
          .object({
            seq: z.number().int().min(0),
            type: EventTypeEnum,
            payload: z.record(z.string(), z.unknown()),
          })
          .strict(),
      )
      .min(1)
      .max(LIMITS.EVENT_BATCH_MAX),
  })
  .strict();

export const CompleteSchema = z
  .object({
    type: z.literal('complete'),
    task_id: PublicId,
    session_id: z.string().min(1).max(64),
    result: z.string().max(TEXT_MAX),
    cost_usd: z.number().nonnegative().optional(),
    model_usage: z.record(z.string(), z.unknown()).optional(),
    num_turns: z.number().int().nonnegative().optional(),
    diff: z.string().max(DIFF_MAX).optional(),
    commits: z
      .array(z.object({ sha: z.string().min(7).max(64), message: z.string().max(500) }).strict())
      .max(200)
      .optional(),
  })
  .strict();

export const FailSchema = z
  .object({
    type: z.literal('fail'),
    task_id: PublicId,
    reason: z.enum(FAIL_REASONS),
    detail: z.string().max(TEXT_MAX).optional(),
  })
  .strict();

export const CancelledAckSchema = z
  .object({ type: z.literal('cancelled_ack'), task_id: PublicId, killed: z.boolean() })
  .strict();

export const IgnoredSchema = z
  .object({ type: z.literal('ignored'), task_id: PublicId, reason: z.enum(IGNORED_REASONS) })
  .strict();

export const PingSchema = z.object({ type: z.literal('ping') }).strict();

/** Agent→Hub 提问帧（PRD F4：最终输出层 ASK 确认后上行；Hub 插 question 消息并转 waiting_confirm） */
export const QuestionSchema = z
  .object({
    type: z.literal('question'),
    task_id: PublicId,
    content: z.string().min(1).max(TEXT_MAX),
    options: z.array(z.string().max(300)).min(2).max(8).optional(),
  })
  .strict();

export const AgentReadySchema = z.object({ type: z.literal('agent_ready') }).strict();

export const FlushDoneSchema = z
  .object({ type: z.literal('flush_done'), flushed_events: z.number().int().min(0) })
  .strict();

export const ReconcilePayloadSchema = z
  .object({ running_tasks: z.array(PublicId).max(1000), completed_pending: z.array(PublicId).max(1000) })
  .strict();

export const ReconcileFrameSchema = ReconcilePayloadSchema.extend({ type: z.literal('reconcile') }).strict();

export const HelloPayloadSchema = HelloSchema;

/* ---------- 需求沟通聊天帧（独立于任务管道：chat_id/message_id 关联回合；
 *  下行实时性：chat_reply/chat_fail 落库后 Hub 经 USER_PUSH `chat.event` 帧推给会话属主
 *  （P1 协议基线修订 7→8，已授权）；Web 端 REST 轮询保留作断线重连兜底） ---------- */

/** Hub→Agent：派发一轮聊天（prompt 含角色块/总结指令；session_id 供多轮 resume 接续；
 *  images 可选=用户随消息上传的图片元数据——不内联 base64（绕开 1MB WS 帧上限），
 *  Agent 经 GET /api/agent/uploads/:id 下载到仓库外临时目录、本地路径烘入 prompt 供 Read 查看） */
export const ChatAssignSchema = z
  .object({
    type: z.literal('chat_assign'),
    chat_id: z.number().int().min(1),
    message_id: z.number().int().min(1),
    prompt: z.string().min(1).max(TEXT_MAX),
    workdir: z.string().min(1).max(4096),
    session_id: z.string().min(1).max(64).optional(),
    timeout_s: z.number().int().positive().optional(),
    images: z.array(ChatImageAttachmentSchema).max(CHAT_IMAGE_MAX_PER_MSG).optional(),
  })
  .strict();

/** Agent→Hub：聊天回复（session_id 回传，Hub 存会话供下一轮 resume）。
 *  question/options（T-116 待确认提问）：回合末解析到 TASK_RELAY_ASK 标记时携带——Hub 据此
 *  落库 kind=question 行（options 缺省/少于 2 项 → 无选项按钮，前端「（等待输入答复）」提示）；
 *  result 仍为完整回合文本（叙述部分含标记行原样，Hub 落叙述行前经 stripAskMarkerLines 清洁）。
 *  model_usage（T-125 对话 token 上报）：result 成功路径的 SDK modelUsage（形状同任务侧
 *  CompleteSchema.model_usage）——Hub 落库 chat_messages.model_usage_json 供项目 token 全景聚合；
 *  可选（旧 Agent 不携 → 落 NULL，历史回合留空不造数） */
export const ChatReplySchema = z
  .object({
    type: z.literal('chat_reply'),
    chat_id: z.number().int().min(1),
    message_id: z.number().int().min(1),
    session_id: z.string().min(1).max(64),
    result: z.string().min(1).max(TEXT_MAX),
    cost_usd: z.number().nonnegative().optional(),
    num_turns: z.number().int().nonnegative().optional(),
    question: z.string().min(1).max(TEXT_MAX).optional(),
    options: z.array(z.string().min(1).max(OPTION_MAX_LEN)).max(OPTIONS_MAX).optional(),
    model_usage: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/** Agent→Hub：聊天回合失败（reason 枚举；detail 补充细节入消息 error 列） */
export const ChatFailSchema = z
  .object({
    type: z.literal('chat_fail'),
    chat_id: z.number().int().min(1),
    message_id: z.number().int().min(1),
    reason: z.enum(CHAT_FAIL_REASONS),
    detail: z.string().max(TEXT_MAX).optional(),
  })
  .strict();

/** Agent→Hub：伴随会话任务进度（T-γ）：{chat_id, task_id, content, milestone?}——不耦合 message_id
 *  （进度=任务侧自发产出，非对某条用户消息的应答）。Hub 校验 agent 归属 + 任务↔会话绑定 + 配额
 *  后落库 chat_messages(kind=task_progress, role=system) 并经 chat.event 推会话属主；
 *  纯下行：不触发 chat_assign 回合、不占会话 busy。milestone 仅固定事件（started 等），
 *  内容里程碑（探索完成等）由 agent 以一句话自述（无枚举）。 */
export const ChatProgressSchema = z
  .object({
    type: z.literal('chat_progress'),
    chat_id: z.number().int().min(1),
    task_id: PublicId,
    content: z.string().min(1).max(CHAT_PROGRESS_MAX_LEN),
    milestone: z.enum(CHAT_MILESTONES).optional(),
  })
  .strict();

/** Agent→Hub：对话线程回合内工具活动快照（T-102）：chat_assign 回合执行期间，chat-runner 以
 *  ≥ CHAT_TOOL_ACTIVITY_MIN_INTERVAL_MS 节流上报最近一次工具调用（仅工具名+单行摘要）。
 *  Hub 校验会话归属/回合 pending 后**原样转发**为 chat.event 合成行（kind=tool_activity、
 *  id=-(message_id)、tool 列携工具名）——不落库（REST 不含该 kind）、回合结束由前端清除；
 *  活性可视化（web「思考中」气泡下工具活动条）数据源，与活性熔断共享同一 SDK 消息流。 */
export const ChatToolActivitySchema = z
  .object({
    type: z.literal('chat_tool_activity'),
    chat_id: z.number().int().min(1),
    message_id: z.number().int().min(1),
    tool: z.string().min(1).max(200),
    summary: z.string().max(300),
  })
  .strict();

/** Hub→Agent：中断聊天回合（T-137，回合粒度、独立于任务 cancel 链）。web 点中断按钮 → hub REST
 *  校验归属+caps（无 chat_cancel cap 的 agent 409 cancel_unsupported，不产生半态）→ 用户行置
 *  cancelled + 本帧下发；Agent 终止当前回合 CLI 子进程（aborts key=`chat-<chat_id>`）后回
 *  chat_cancelled（携不完整回复原文与 session_id）。旧 agent 不识别此帧（unknown-frame 安全
 *  忽略）——hub 以 caps 前置拒绝防「用户行已 cancelled 而 agent 仍在跑」半态。 */
export const ChatCancelSchema = z
  .object({
    type: z.literal('chat_cancel'),
    chat_id: z.number().int().min(1),
    message_id: z.number().int().min(1),
  })
  .strict();

/** Agent→Hub：聊天回合中断回执（T-137）。partial_result = 中断时已收集的不完整回复原文
 *  （空/未产出 → 不携；hub 落 agent 行 status=cancelled 保留原文标记，页面折叠展示）；
 *  session_id = 当前 CLI 会话 id（init 已到达才携——resume 接续性保持，中断回合内容已入会话文件）。
 *  hub 幂等处理（回合行已 cancelled → 仅补 partial 行/session_id；迟到/重复帧 stale 安全）。 */
export const ChatCancelledSchema = z
  .object({
    type: z.literal('chat_cancelled'),
    chat_id: z.number().int().min(1),
    message_id: z.number().int().min(1),
    session_id: z.string().min(1).max(64).optional(),
    partial_result: z.string().max(TEXT_MAX).optional(),
  })
  .strict();

/* ---------- 执行中用户指令注入（T-δ：判定确认后回合边界注入任务 CLI 会话） ---------- */

/** Agent→Hub：注入状态回执。queued=已持有待写入（等回合边界/下一轮 run；hub 侧仍为 queued）；
 *  injected=已写入任务 CLI 会话 stdin（下一回合边界生效）；dropped=不可注入（无活动执行/
 *  写入失败，reason 人读原因）。hub 幂等处理（重复/迟到回执安全：状态只前进不后退）。 */
export const TaskInjectAckSchema = z
  .object({
    type: z.literal('task_inject_ack'),
    task_id: PublicId,
    message_id: z.number().int().min(1),
    state: z.enum(TASK_INJECT_ACK_STATES),
    reason: z.string().max(500).optional(),
  })
  .strict();

/* ---------- 执行中实时 diff（T-79 乙：Agent 周期只读快照上行 → Hub 存最新 → web 下行） ---------- */

/** Agent→Hub：执行中实时 diff 快照。基于执行前基线树的只读 git diff（临时索引机制，不触碰
 *  真实 index/工作树）；agent 侧节流（≥ LIVE_DIFF_MIN_INTERVAL_MS）且内容有变化才发；
 *  diff 超 LIVE_DIFF_MAX_BYTES 截断 + truncated=true。语义为「最新态」非事件流水：
 *  Hub 覆盖式存 tasks.live_diff 并推 USER_PUSH task.live_diff 给属主（非终态守卫）。 */
export const TaskLiveDiffSchema = z
  .object({
    type: z.literal('task_live_diff'),
    task_id: PublicId,
    diff: z.string().max(LIVE_DIFF_MAX_BYTES),
    truncated: z.boolean(),
  })
  .strict();

/* ---------- 升级通道帧（docs/agent-upgrade.md §6；hub 基线 = 自己下发 tarball 的 VERSION） ---------- */

/** Agent→Hub：升级受理（开始 drain；§10 门禁：停领新活/聊天 busy/等待在跑工作退出） */
export const UpgradeAcceptedSchema = z
  .object({ type: z.literal('upgrade_accepted'), version: z.string().min(1).max(50) })
  .strict();

/** Agent→Hub：等待在跑工作完成（drain 挂起；running=在跑任务 public_id 清单，chat=在跑聊天轮次数） */
export const UpgradeDeferredSchema = z
  .object({
    type: z.literal('upgrade_deferred'),
    running: z.array(PublicId).max(1000),
    chat: z.number().int().min(0).max(1000),
  })
  .strict();

/** Agent→Hub：升级完成（即将重启重连；version=换入后的新版本 x.y.z[+sha]） */
export const UpgradeDoneSchema = z
  .object({ type: z.literal('upgrade_done'), version: z.string().min(1).max(50) })
  .strict();

/** Agent→Hub：升级失败（stage 阶段枚举；error 人读原因入 upgrade_state_json 供 UI 浮出） */
export const UpgradeFailedSchema = z
  .object({
    type: z.literal('upgrade_failed'),
    stage: z.enum(UPGRADE_FAILED_STAGES),
    error: z.string().min(1).max(TEXT_MAX),
  })
  .strict();

/** Agent→Hub：附件缓存清除回执（T-113）。ok=false + error 人读原因（如磁盘删除失败）；
 *  freed_bytes = 本次清除释放字节数（成功时携带，UI 提示用）。hub 侧 REST 等待本帧收敛
 *  POST /api/agents/:id/clear-cache（断线/超时各自收敛错误码）。 */
export const CacheClearedAckSchema = z
  .object({
    type: z.literal('cache_cleared'),
    ok: z.boolean(),
    freed_bytes: z.number().int().nonnegative().optional(),
    error: z.string().max(500).optional(),
  })
  .strict();
export type CacheClearedAck = z.infer<typeof CacheClearedAckSchema>;

export const AGENT_UP_FRAME = z.discriminatedUnion('type', [
  HelloSchema.extend({ type: z.literal('hello') }).strict(),
  StartedSchema,
  EventBatchSchema,
  CompleteSchema,
  FailSchema,
  CancelledAckSchema,
  IgnoredSchema,
  PingSchema,
  QuestionSchema,
  AgentReadySchema,
  FlushDoneSchema,
  ReconcileFrameSchema,
  ChatReplySchema,
  ChatFailSchema,
  ChatProgressSchema,
  ChatToolActivitySchema,
  ChatCancelledSchema,
  TaskInjectAckSchema,
  TaskLiveDiffSchema,
  UpgradeAcceptedSchema,
  UpgradeDeferredSchema,
  UpgradeDoneSchema,
  UpgradeFailedSchema,
  CacheClearedAckSchema,
]);

/* ---------- Agent 下行帧 ---------- */

export const HelloOkSchema = z
  .object({
    type: z.literal('hello_ok'),
    agent_id: z.string().min(1).max(64),
    server_time: z.number().int(),
    executor_type: z.enum(EXECUTOR_TYPES),
    protocol_version: z.string().min(1).max(20),
  })
  .strict();

/** 任务图片附件元数据（assign 下发；Agent 经 GET /api/agent/artifacts/:id 拉取落盘） */
export const TaskAttachmentSchema = z
  .object({
    id: z.number().int().min(0),
    filename: z.string().min(1).max(300),
    mime_type: z.string().min(1).max(100),
    size: z.number().int().min(0),
  })
  .strict();

/** v2.2 定案：assign 不携带 permission_mode（Agent 本地配置 only） */
export const AssignSchema = z
  .object({
    type: z.literal('assign'),
    task_id: PublicId,
    prompt: z.string().min(1).max(TEXT_MAX),
    workdir: z.string().min(1).max(4096),
    session_id: z.string().min(1).max(64).optional(),
    timeout_s: z.number().int().positive().optional(),
    max_budget_usd: z.number().nonnegative().optional(),
    auto_commit_push: z.boolean().optional(),
    /** 任务图片附件（用户随任务上传/粘贴的截图；Agent 下载后以本地路径烘入执行） */
    attachments: z.array(TaskAttachmentSchema).max(50).optional(),
    /** 伴随会话内部 id（T-γ）：任务绑定聊天会话时下发——Agent 回传 chat_progress 帧寻址用；
     *  未绑定任务省略（Agent 零 chat_progress 行为） */
    chat_id: z.number().int().min(1).optional(),
  })
  .strict();

/** Hub→Agent：执行中用户指令注入（T-δ）。用户在伴随会话确认注入后下发——message_id =
 *  chat_messages.id（留痕寻址）；content=注入文本（agent 侧包【用户注入】语境块写入任务
 *  正在执行的同一 CLI 会话 stdin，回合边界温和生效，不做 interrupt）。断线对账：hub 在
 *  agent hello 重连时对 queued 注入重发本帧（agent 按 message_id 幂等去重+重报 ack）。 */
export const TaskInjectSchema = z
  .object({
    type: z.literal('task_inject'),
    task_id: PublicId,
    message_id: z.number().int().min(1),
    content: z.string().min(1).max(CHAT_TEXT_MAX),
  })
  .strict();

/** 取消帧：rollback=true（docs/agent-upgrade.md §9 看板「取消并回滚」）→ Agent 中断执行器后
 *  以执行前基线树回滚任务更改（§7 模块）并把结果写任务线程事件；旧 agent 无 caps 不识别此标志
 *  （既有 unknown-frame 语义安全：按普通取消处理——hub 对无 caps agent 隐藏入口，不产生半态）。 */
export const CancelSchema = z
  .object({ type: z.literal('cancel'), task_id: PublicId, rollback: z.boolean().optional() })
  .strict();

export const AnswerSchema = z
  .object({
    type: z.literal('answer'),
    task_id: PublicId,
    message_id: z.number().int().min(0),
    option: z.string().max(300).optional(),
  })
  .strict();

export const PongSchema = z.object({ type: z.literal('pong') }).strict();

export const ReconcileRejectSchema = z
  .object({
    type: z.literal('reconcile_reject'),
    task_id: PublicId,
    reason: z.enum(['terminal_state', 'not_found', 'ownership_mismatch']),
  })
  .strict();

/** Hub→Agent：推送升级指令（docs/agent-upgrade.md §6）。src = tarball 路径（相对 hub HTTP 基址，
 *  Agent 与自身 httpBase 拼接下载）；sha256 = tarball 校验和（下载后强制校验，§10）；
 *  force=true 为强制升级（§8：中断在跑 executor + 取消回滚闭环后才换包）；
 *  tasks = 强制升级时被 hub 取消的任务 public_id 集（§8 回滚范围精确制：agent 仅回滚这些任务，
 *  上下文丢失 → 回滚失败中止升级，不误滚无关任务）。 */
export const UpgradeSchema = z
  .object({
    type: z.literal('upgrade'),
    version: z.string().min(1).max(50),
    src: z.string().min(1).max(4096),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    force: z.boolean().optional(),
    tasks: z.array(PublicId).max(200).optional(),
  })
  .strict();

/** Hub→Agent：清除本地附件缓存（T-113）。Agent 删除 attach-cache 目录后回 cache_cleared ack；
 *  旧 agent 无缓存模块不识别此帧（unknown-frame 安全忽略），hub 以 caps 前置拒绝不产生半态。 */
export const CacheClearSchema = z.object({ type: z.literal('cache_clear') }).strict();

/** Hub→Agent：远程仓库同步指令（T-131）。workdir = hub 三级链解析出的本机有效工作目录
 * （agent 本地路径 ?? project.repo_path）；remotes = 项目远程地址清单（主地址在前，clone 回退序）。
 * Agent 据此 ensureRepo（本地缺失自动 clone，主优先镜像回退）；旧 agent 不识别此帧
 * （unknown-frame 安全忽略），hub 侧 Web 手动重 clone 入口以 caps/版本前置隐藏不产生半态。 */
export const RepoSyncSchema = z
  .object({
    type: z.literal('repo_sync'),
    workdir: z.string().min(1).max(4096),
    remotes: z.array(z.string().min(1).max(2000)).max(10),
  })
  .strict();

export const AGENT_DOWN_FRAME = z.discriminatedUnion('type', [
  HelloOkSchema,
  AssignSchema,
  ChatAssignSchema,
  TaskInjectSchema,
  ChatCancelSchema,
  CancelSchema,
  AnswerSchema,
  PongSchema,
  ReconcileRejectSchema,
  UpgradeSchema,
  CacheClearSchema,
  RepoSyncSchema,
]);

/* ---------- 用户 WS 推送判别联合 ---------- */

const TaskSummary = z
  .object({ id: z.number().int(), public_id: PublicId, title: z.string().max(500), status: TaskStatusEnum })
  .strict();
/** 线程消息（验收 G3：导出为单一事实源，Web 补传/Agent 轮询共用） */
export const MessageSummarySchema = z
  .object({
    id: z.number().int(),
    kind: z.enum(['comment', 'question', 'result', 'status']),
    content: z.string().max(TEXT_MAX),
    author_type: z.enum(['system', 'user', 'agent']),
  })
  .strict();
const MessageSummary = MessageSummarySchema;
/** GET messages?after 响应（含 watch 续接游标 last_id） */
export const MessagesResponseSchema = z
  .object({ messages: z.array(MessageSummarySchema).max(1000), last_id: z.number().int().nullable() })
  .strict();
const ArtifactSummary = z
  .object({ id: z.number().int(), filename: z.string().max(500), kind: z.string().min(1).max(32), size: z.number().int().nonnegative() })
  .strict();

export const USER_PUSH = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task.created'), task: TaskSummary }).strict(),
  z.object({ type: z.literal('task.status'), task_id: PublicId, status: TaskStatusEnum }).strict(),
  z.object({ type: z.literal('task.message'), task_id: PublicId, message: MessageSummary }).strict(),
  z.object({ type: z.literal('task.event'), task_id: PublicId, seq: z.number().int().min(0), event_type: EventTypeEnum, payload: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ type: z.literal('task.artifact'), task_id: PublicId, artifact: ArtifactSummary }).strict(),
  /** 执行中实时 diff 下行（T-79 乙第 9 帧；T-98 帧瘦身）：载荷=文件清单元数据（path/±行数，
   *  Hub 收 agent 全文帧时解析）——diff 全文不再随帧下发，仅弹窗打开时经
   *  GET /api/tasks/:publicId/diff 按需拉取；断线重连走 REST 任务行（live_diff_files 清单）
   *  兜底；仅 Hub→Web */
  z
    .object({
      type: z.literal('task.live_diff'),
      task_id: PublicId,
      files: z.array(LiveDiffFileSchema).max(LIVE_DIFF_FILES_MAX),
      truncated: z.boolean(),
      updated_at: z.string().min(1).max(40),
    })
    .strict(),
  z.object({ type: z.literal('agent.status'), agent_id: z.string().min(1).max(64), status: z.enum(['online', 'offline']), last_seen_at: z.string().nullable() }).strict(),
  z.object({ type: z.literal('schedule.fired'), schedule_id: z.number().int(), task_id: PublicId }).strict(),
  /** 聊天消息实时下行（P1 第 8 帧）：reply/failed/summary 均以落库消息行为载荷；仅 Hub→Web。
   *  载荷另含两类**不落库合成行**（REST 响应不含）：tool_activity（T-102，id=-(回合 message_id)）、
   *  session_read（T-126 已读游标推进——已读上报成功后推账号全部在线端，实时清零未读徽标，
   *  id=-(会话 id)） */
  z.object({ type: z.literal('chat.event'), session_id: z.number().int().min(1), message: ChatMessageSchema }).strict(),
]);

/* ---------- 轮询降级端点 DTO（与 v8 同构，状态名用规范枚举） ---------- */

export const HeartbeatResponseSchema = z
  .object({
    agent: z
      .object({
        id: z.number().int(),
        name: z.string().max(200),
        status: z.enum(['online', 'offline']),
        executor_type: z.enum(EXECUTOR_TYPES),
        protocol_version: z.string().min(1).max(20),
        docs_url: z.string().max(500).optional(),
      })
      .strict(),
    server_time: z.number().int(),
  })
  .strict();

export const TaskListItemSchema = z
  .object({ public_id: PublicId, title: z.string().max(500), status: TaskStatusEnum, project_id: z.number().int(), priority: z.enum(PRIORITIES) })
  .strict();

/** 产物元数据（验收 G2：(task_id,sha256) 唯一去重的 sha256 契约） */
export const ArtifactMetaSchema = z
  .object({
    id: z.number().int(),
    task_id: PublicId,
    filename: z.string().min(1).max(500),
    title: z.string().max(500),
    kind: z.enum(ARTIFACT_KINDS),
    mime_type: z.string().min(1).max(100),
    size: z.number().int().nonnegative().max(LIMITS.ATTACHMENT_MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

/** GET /tasks/:pubId/context 响应（验收 G1：接续前情注入，轮询降级拉取；WS 主路径由 Hub 烘进 assign.prompt） */
export const ContextResponseSchema = z
  .object({
    source: z
      .object({
        public_id: PublicId,
        title: z.string().max(500),
        summary: z.string().max(800),
        recent_messages: z
          .array(
            z
              .object({
                id: z.number().int(),
                kind: z.enum(['comment', 'question', 'result', 'status']),
                content: z.string().max(300),
                author_type: z.enum(['system', 'user', 'agent']),
              })
              .strict(),
          )
          .max(10),
      })
      .strict()
      .nullable(),
    ancestors: z
      .array(z.object({ public_id: PublicId, title: z.string().max(500), summary: z.string().max(800) }).strict())
      .max(5),
  })
  .strict();

/**
 * wire↔列映射（验收 G4；client-connection §6）。裁定：wire 侧 cost 字段名 = cost_usd（与列同名），
 * 文档 §6 原写 cost 系笔误已同步修正。
 */
export const COMPLETE_FRAME_TO_TASK_COLUMNS: Readonly<Record<string, string>> = {
  session_id: 'session_id',
  result: 'result_summary',
  cost_usd: 'cost_usd',
  model_usage: 'model_usage_json',
  num_turns: 'num_turns',
  diff: 'diff_snapshot',
  commits: 'commits_json',
};

export const ClaimRequestSchema = z.object({ public_id: PublicId }).strict();

export const StatusPatchSchema = z.object({ status: z.enum(['running', 'waiting_confirm', 'done', 'failed']) }).strict();

export const MessagePostSchema = z
  .object({
    kind: z.enum(['comment', 'question', 'result']),
    content: z.string().min(1).max(TEXT_MAX),
    options: z.array(z.string().max(300)).min(2).max(8).optional(),
  })
  .strict();

export const FollowupsRequestSchema = z
  .object({
    items: z
      .array(z.object({ title: z.string().min(1).max(500), description: z.string().max(TEXT_MAX).optional() }).strict())
      .min(1)
      .max(8),
  })
  .strict();

export const ReconcileRequestSchema = ReconcilePayloadSchema;

export const StateProbeResponseSchema = z.object({ public_id: PublicId, status: TaskStatusEnum }).strict();