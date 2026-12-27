import { z } from 'zod';
import {
  CHAT_IMAGE_MAX_PER_MSG,
  CHAT_INJECT_STATES,
  CHAT_INJECT_VERDICTS,
  CHAT_MILESTONES,
  CHAT_MESSAGE_KINDS,
  CHAT_ROLES,
  CHAT_SESSION_LIST_LIMIT,
  CHAT_SESSION_STATUSES,
  CHAT_TEXT_MAX,
  CHAT_TURN_STATUSES,
  DIFF_MAX,
  NOTIFICATION_TYPES,
  PRIORITIES,
  PUBLIC_ID_RE,
  ROLES,
  TASK_STATUSES,
  TEXT_MAX,
  TITLE_MAX,
  UPGRADE_FAILED_STAGES,
} from './constants.js';

/**
 * REST DTO（architecture §4.1）。全部 .strict()；
 * IDOR 总规则：引用型实体 ID 的归属校验在 Hub 路由层执行（schema 只校验形状）。
 */

const EmailShape = z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'invalid email shape');
const PublicId = z.string().regex(PUBLIC_ID_RE);

export const RegisterRequestSchema = z
  .object({
    email: EmailShape,
    password: z.string().min(10).max(128),
    name: z.string().min(1).max(100),
  })
  .strict();

export const LoginRequestSchema = z.object({ email: EmailShape, password: z.string().min(1).max(128) }).strict();

export const LoginResponseSchema = z
  .object({
    token: z.string().min(20).max(2048),
    user: z
      .object({ id: z.number().int(), email: EmailShape, name: z.string().max(100), role: z.enum(ROLES) })
      .strict(),
  })
  .strict();

export const WsTicketResponseSchema = z
  .object({ ticket: z.string().min(20).max(200), expires_in: z.number().int().positive() })
  .strict();

/** v2.2 定案：bind 仅 JWT 途径；openid 永不客户端传入 */
export const WechatBindSchema = z.object({ bind_ticket: z.string().min(10).max(200) }).strict();

/** v2.2 定案：创建任务不含 permission_mode（Agent 本地配置 only，tasks 列为审计快照） */
export const CreateTaskRequestSchema = z
  .object({
    project_id: z.number().int().min(0),
    title: z.string().min(1).max(TITLE_MAX),
    description: z.string().max(TEXT_MAX).optional(),
    priority: z.enum(PRIORITIES).optional(),
    timeout_s: z.number().int().positive().optional(),
    max_budget_usd: z.number().nonnegative().optional(),
    auto_commit_push: z.boolean().optional(),
    followup_of: PublicId.optional(),
    parent_source: PublicId.optional(),
    /** 预上传图片 id（POST /api/uploads 返回）；创建时落为任务附件（images ≤ 20） */
    image_ids: z.array(z.number().int().min(0)).max(20).optional(),
    /** 需求沟通聊天会话 id（POST /api/chat/sessions 返回）：创建时烘入沟通记录为任务起始上下文；
     *  会话转为任务伴随频道（保持 active，任务存续期可继续沟通；不再关闭） */
    chat_session_id: z.number().int().min(0).optional(),
    /** 指定执行 Agent（T-135）：须属本项目（hub 归属校验违者 404）；派发只派给该 Agent——
     *  其离线时任务排队等待上线、不回落其他 Agent；缺省 = 系统自选（任一在线 Agent 可领） */
    agent_id: z.number().int().min(0).optional(),
  })
  .strict();

/**
 * 任务链条节点（前置任务追溯）：GET /api/tasks/:publicId 响应随附 `chain` 的节点 DTO。
 * chain = followup_of 谱系全量视图（祖先 → 当前任务 → 后代，含分支）；
 * 节点只含导航所需最小字段，完整数据经各自详情端点获取。
 */
export const TaskChainNodeSchema = z
  .object({
    public_id: PublicId,
    title: z.string().max(TITLE_MAX),
    status: z.enum(TASK_STATUSES),
    created_at: z.string(),
    /** 源任务 public 编号；null = 链头（或悬空/跨用户引用不可解析） */
    followup_of: PublicId.nullable(),
  })
  .strict();
export type TaskChainNode = z.infer<typeof TaskChainNodeSchema>;

export const MessageReplySchema = z
  .object({ content: z.string().min(1).max(TEXT_MAX), option: z.string().max(300).optional() })
  .strict();

/**
 * 取消任务请求体（POST /api/tasks/:publicId/cancel，docs/agent-upgrade.md §9）。
 * rollback=true →「取消并回滚」：cancel 帧携带 rollback 标志，Agent 中断执行器后以执行前基线树
 * 恢复工作区、已推送提交 revert（§7 模块）。仅 running/waiting_confirm 有回滚意义
 * （pending/assigned 未执行无更改）；无 caps 旧 agent 由 hub 拒 rollback_unsupported（UI 隐藏入口）。
 */
export const CancelTaskRequestSchema = z.object({ rollback: z.boolean().optional() }).strict();

/**
 * Agent 升级状态详情（agents.upgrade_state_json 解析；GET /api/agents 行内 upgrade_info）。
 * 按 upgrade_state 取值语义填充：draining → running/chat（等待清单，UI「等待任务 T-xx 完成中」）；
 * failed → stage/error（升级失败浮出）；done → version（换入版本）。
 */
export const AgentUpgradeInfoSchema = z
  .object({
    running: z.array(z.string().min(1).max(20)).max(1000).optional(),
    chat: z.number().int().min(0).max(1000).optional(),
    stage: z.enum(UPGRADE_FAILED_STAGES).optional(),
    error: z.string().max(TEXT_MAX).optional(),
    version: z.string().min(1).max(50).optional(),
  })
  .strict();
export type AgentUpgradeInfo = z.infer<typeof AgentUpgradeInfoSchema>;

export const ScheduleRequestSchema = z
  .object({
    name: z.string().min(1).max(200),
    cron: z.string().min(1).max(200),
    timezone: z.string().min(1).max(100),
    prompt_template: z.string().min(1).max(TEXT_MAX),
    project_id: z.number().int().min(0),
    agent_id: z.number().int().min(0).optional(),
  })
  .strict();

export const AgentCreatedResponseSchema = z
  .object({
    agent: z
      .object({ id: z.number().int(), name: z.string().max(200), key_mask: z.string().max(64), project_id: z.number().int() })
      .strict(),
    token: z.string().min(20).max(200),
  })
  .strict();

/* ---------- T-131 项目级远程仓库清单 / Agent 本地路径 ---------- */

/** 远程地址上限（主 + 镜像/多协议）与单条长度上限 */
export const REMOTES_MAX = 10;
export const REMOTE_URL_MAX = 2000;

/** 远程地址凭据校验：平台只存 URL 不落任何凭据——拒绝 scheme://user:pass@ 口令形态
 * （凭据完全靠各机本地 git 环境：SSH key / credential helper）。字符串级校验：
 * SSH scp 形态 `git@host:path` 的 git 是用户名非凭据（无 scheme:// 前缀）合法放行；
 * 不做盘符/平台格式假设。token 形态凭据（https://<token>@host）无法格式识别，靠文档纪律约束。 */
export const REMOTE_URL_CREDENTIAL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/i;
export function isRemoteUrlSafe(url: string): boolean {
  return !REMOTE_URL_CREDENTIAL_RE.test(url);
}

/** 字符串数组 JSON 列解析（hub Row → API/web 输出；远程地址清单/弱校验警告共用）：
 *  损坏/空/非数组 → 空数组；截断上限 REMOTES_MAX */
export function parseStringArrayJson(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, REMOTES_MAX);
  } catch {
    return [];
  }
}

/** Agent 本地仓库路径自报请求体（POST /api/agent/repo-path，X-Agent-Key）：repo_path =
 * agent config 自报值；warnings = agent 侧弱校验警告（目录不存在/非 git 仓库/remote 与清单
 * 不匹配等）——弱校验语义：警告仅记录展示，不阻断上报与派发。 */
export const AgentRepoPathReportSchema = z
  .object({
    repo_path: z.string().min(1).max(4096),
    warnings: z.array(z.string().min(1).max(2000)).max(10).optional(),
  })
  .strict();
export type AgentRepoPathReport = z.infer<typeof AgentRepoPathReportSchema>;

/**
 * 系统通知 DTO（通知中心模块）：GET /api/notifications 列表项。
 * task_public_id/task_title 由 notifications LEFT JOIN tasks 得出（导航跳转用；
 * 悬空引用 → null，前端退化为纯文本展示）；read_at null = 未读。
 */
export const NotificationSchema = z
  .object({
    id: z.number().int(),
    type: z.enum(NOTIFICATION_TYPES),
    task_public_id: PublicId.nullable(),
    task_title: z.string().max(TITLE_MAX).nullable(),
    body: z.string().max(1000).nullable(),
    read_at: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();
export type NotificationDTO = z.infer<typeof NotificationSchema>;

export const NotificationsResponseSchema = z
  .object({
    notifications: z.array(NotificationSchema).max(200),
    unread_count: z.number().int().nonnegative(),
  })
  .strict();
export type NotificationsResponse = z.infer<typeof NotificationsResponseSchema>;

/* ---------- 需求沟通聊天 DTO（创建任务前与 Agent 澄清需求；IDOR：会话按属主校验，违者 404） ---------- */

/** POST /api/chat/sessions 请求：聊天会话绑定项目（Agent 在该项目仓库内沟通）；
 *  followup_of 可选（T-编号）：接续任务场景——Hub 按归属+同项目校验（违者 404 source_not_found）
 *  后落库 source_task_id，首轮 prompt 烘入【源任务上下文】块。
 *  first_message 可选（T-α 草稿态：面板先开、首条消息才建会话）：携带时 Hub 原子完成
 *  建会话 + 落首条消息 + 派发 chat_assign（任一步校验失败不落库，零孤儿）；形状与
 *  ChatMessagePostSchema 同源（≤ CHAT_IMAGE_MAX_PER_MSG 张图、纯图消息合法） */
export const CreateChatSessionRequestSchema = z
  .object({
    project_id: z.number().int().min(0),
    followup_of: PublicId.optional(),
    first_message: z
      .object({
        content: z.string().max(CHAT_TEXT_MAX),
        image_ids: z.array(z.number().int().min(1)).max(CHAT_IMAGE_MAX_PER_MSG).optional(),
      })
      .strict()
      .optional(),
    /** 指定派发 Agent（T-135）：须属本项目（hub 归属校验违者 404）；其在线+连接存活时绑定派发，
     *  离线时回退任一在线 Agent 并更新绑定（chat_sessions.agent_id）；缺省 = 系统自选 */
    agent_id: z.number().int().min(0).optional(),
  })
  .strict();

/**
 * 聊天图片附件元数据（chat_messages.attachments_json 解析 / chat_assign.images 下发同形）。
 * 仅元数据不含内容：Web 经 GET /api/uploads/:id（JWT）取 blob 显示，Agent 经
 * GET /api/agent/uploads/:id（agent key + 归属校验）下载到仓库外临时目录供 Read 查看。
 */
export const ChatImageAttachmentSchema = z
  .object({
    id: z.number().int().min(1),
    filename: z.string().min(1).max(500),
    mime_type: z.string().min(1).max(200),
    size: z.number().int().nonnegative(),
  })
  .strict();
export type ChatImageAttachment = z.infer<typeof ChatImageAttachmentSchema>;

/** POST /api/chat/sessions/:id/messages 请求；
 *  image_ids 可选（≤ CHAT_IMAGE_MAX_PER_MSG 张，POST /api/uploads 预上传返回的 id）：
 *  归属校验违者 404 upload_not_found、单张超 CHAT_IMAGE_MAX_BYTES → 400 image_too_large、超限 400 */
export const ChatMessagePostSchema = z
  .object({
    content: z.string().max(CHAT_TEXT_MAX),
    image_ids: z.array(z.number().int().min(1)).max(CHAT_IMAGE_MAX_PER_MSG).optional(),
  })
  .strict();

/** POST /api/chat/sessions/:id/messages/:messageId/edit 请求（T-137 编辑重发）：
 *  原址覆盖用户消息内容并以新内容续起新回合（resume 会话上下文不丢）；图片附件不变
 *  （原行 attachments 保留，编辑仅改措辞）。空文本 → 400 invalid_request（路由层判） */
export const ChatMessageEditRequestSchema = z
  .object({
    content: z.string().max(CHAT_TEXT_MAX),
  })
  .strict();

/** 「从对话生成」产物：总结对话得到的任务标题 + 描述（回填新建任务表单） */
export const ChatSummarySchema = z
  .object({ title: z.string().min(1).max(TITLE_MAX), description: z.string().max(TEXT_MAX) })
  .strict();

/** 判定回合产物（chat_messages.verdict_json 解析；T-δ）：意图分类 + 一句话依据 + 给用户的建议。
 *  verdict=unclear 为解析失败兜底（不自动分流，仍出确认按钮交人工裁定） */
export const ChatInjectVerdictSchema = z
  .object({
    verdict: z.enum(CHAT_INJECT_VERDICTS),
    reason: z.string().max(500),
    suggestion: z.string().max(500).optional(),
  })
  .strict();
export type ChatInjectVerdict = z.infer<typeof ChatInjectVerdictSchema>;

/** 注入确认请求（POST /api/chat/sessions/:id/messages/:messageId/inject）：
 *  inject=确认注入任务线程（回合边界）；ignore=忽略（消息仅留会话） */
export const ChatInjectConfirmRequestSchema = z.object({ action: z.enum(['inject', 'ignore']) }).strict();

/** 会话绑定任务引用（T-β 互链）：会话行上最近一条 chat_session_id 指向本会话的任务
 *  （converted 徽章「已转化 T-xx」+「接续任务」followup 预填源 / active 伴随任务标识）；
 *  无绑定任务 → null */
export const ChatSessionTaskRefSchema = z
  .object({
    public_id: PublicId,
    status: z.enum(TASK_STATUSES),
  })
  .strict();
export type ChatSessionTaskRef = z.infer<typeof ChatSessionTaskRefSchema>;

/** 聊天会话 DTO（session_id = 最近一轮 Agent CLI 会话，供 resume 接续） */
export const ChatSessionSchema = z
  .object({
    id: z.number().int(),
    project_id: z.number().int(),
    status: z.enum(CHAT_SESSION_STATUSES),
    session_id: z.string().nullable(),
    summary: ChatSummarySchema.nullable(),
    /** 绑定任务引用（互链展示；新建会话响应恒 null，详情/列表随绑定落库/解绑动态） */
    task: ChatSessionTaskRefSchema.nullable(),
    /** 绑定任务链（T-80 接续复活）：本会话历史绑定的全部任务按 followup_of 串接（祖先→链尾），
     *  链尾=当前绑定（与 task 同一引用）；无绑定 → 空数组。接续复活的会话链上有多代任务，
     *  会话头据此渲染接续链条（历史可点跳转、当前高亮）。缺省容错（旧 hub 无此字段 → 视为无链） */
    task_chain: z.array(ChatSessionTaskRefSchema).max(50).default([]),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

/** 聊天消息 DTO（status 跟踪 Agent 回合：pending 等待回复 / failed 时 error 存原因；
 *  attachments = 用户随消息上传的图片元数据，无图为空数组。
 *  milestone = 任务进度里程碑标识（T-γ：仅 kind=task_progress 行携带，其余恒 null）。
 *  inject_state / verdict = 执行中指令注入生命周期与判定产物（T-δ：仅伴随会话绑定
 *  非终态任务期间的用户消息行携带，其余恒 null）。
 *  tool = 工具名（T-102：仅 chat.event 下行的回合内工具活动合成行 kind=tool_activity 携带，
 *  content 携单行摘要、id=-(回合 message_id)；持久化行恒 null——该 kind 永不落库）。
 *  kind=session_read = 已读游标推进合成行（T-126：已读上报成功后 Hub 经 chat.event 推给账号
 *  全部在线端，实时清零未读徽标；id=-(会话 id) 合成负数 id、**永不落库**——REST 响应不含该 kind）。
 *  options_json = 提问选项数组 JSON（T-116：仅 kind=question 行携带 ["甲","乙"]，
 *  无选项/其余 kind 恒 null；与任务侧 Message.options_json 同列名同语义）。
 *  task_public_id = 进度行归属任务编号（T-127：仅 kind=task_progress 行携带——hub 固定事件
 *  与 agent 上报两通道落库时写入；进度卡据此按行渲染任务链接而非会话当前绑定任务；
 *  历史旧行 NULL → 前端回退解析 content「任务 T-x」前缀；旧 hub 缺省容错 null） */
export const ChatMessageSchema = z
  .object({
    id: z.number().int(),
    role: z.enum(CHAT_ROLES),
    kind: z.enum(CHAT_MESSAGE_KINDS),
    content: z.string().max(TEXT_MAX),
    status: z.enum(CHAT_TURN_STATUSES),
    error: z.string().nullable(),
    attachments: z.array(ChatImageAttachmentSchema),
    milestone: z.enum(CHAT_MILESTONES).nullable(),
    inject_state: z.enum(CHAT_INJECT_STATES).nullable(),
    verdict: ChatInjectVerdictSchema.nullable(),
    tool: z.string().min(1).max(200).nullable().default(null),
    options_json: z.string().nullable(),
    task_public_id: PublicId.nullable().default(null),
    /** 编辑重发时间戳（T-137：用户消息原址覆盖重发后落 now——前端「已编辑」标记；
     *  未编辑/agent/system 行 null。旧 hub 缺省容错 null */
    edited_at: z.string().nullable().default(null),
    created_at: z.string(),
  })
  .strict();

/** GET /api/chat/sessions/:id 响应：全量消息列表（实时性主通道 = USER_PUSH `chat.event` 帧；
 *  本端点为断线重连校准 + 轮询降级兜底） */
export const ChatSessionResponseSchema = z
  .object({
    session: ChatSessionSchema,
    messages: z.array(ChatMessageSchema).max(1000),
    last_id: z.number().int().nullable(),
    /** 中断按钮能力（T-137）：当前可派发 Agent（绑定优先、离线回退）声明 chat_cancel cap
     *  → true；无在线 Agent/旧 agent 无 cap → false（web 隐藏中断按钮，降级不产生半态）。
     *  旧 web 缺省容错 false；REST cancel 端点同判定兜底（409 cancel_unsupported） */
    cancel_supported: z.boolean().default(false),
  })
  .strict();
export type ChatSessionDTO = z.infer<typeof ChatSessionSchema>;
export type ChatMessageDTO = z.infer<typeof ChatMessageSchema>;
export type ChatSummaryDTO = z.infer<typeof ChatSummarySchema>;

/**
 * 会话列表项（GET /api/chat/sessions?project_id=&status=[&q=]）：会话页按项目浏览历史会话。
 * preview = 最近一条对话消息（kind=message）内容单行截断（无消息 → null）；
 * topic = 会话主题（T-115 列表卡片首行）：summary.title 优先，缺省回退首条用户消息
 * 单行截断（无任何来源 → null）；
 * unread_count = 未读 Agent 回复数（T-115：last_read_message_id 之后 role=agent 且
 * kind=message 的行数；打开会话上报已读即清零；旧 hub 缺省容错 default 0）；
 * message_count = 对话消息条数（不含 summarize_request/summary 元回合）；
 * match = 搜索命中信息（T-81：仅 q 参数检索时非 null）——topic=主题命中（snippet null，
 * 主题本身已在行内展示）；content=内容命中（snippet=命中消息片段，命中窗口截断）；
 * 主题与内容同时命中 → content 优先（更具体）；未检索时恒 null（旧 hub 缺省容错）
 */
export const ChatSessionListItemSchema = z
  .object({
    id: z.number().int(),
    project_id: z.number().int(),
    status: z.enum(CHAT_SESSION_STATUSES),
    summary: ChatSummarySchema.nullable(),
    /** 绑定任务引用（同 ChatSessionSchema.task：converted 徽章/接续入口/伴随标识） */
    task: ChatSessionTaskRefSchema.nullable(),
    /** 会话主题（T-115 首行）：summary.title 优先，缺省回退首条用户消息单行截断（旧 hub 缺省容错） */
    topic: z.string().nullable().default(null),
    preview: z.string().nullable(),
    message_count: z.number().int().nonnegative(),
    /** 未读 Agent 回复数（T-115）：last_read_message_id 之后 role=agent kind=message 行数（旧 hub 缺省容错） */
    unread_count: z.number().int().nonnegative().default(0),
    /** 绑定派发 Agent 内部 id（T-135：chat_sessions.agent_id 落库绑定；存量会话 NULL；旧 hub 缺省容错） */
    agent_id: z.number().int().nullable().default(null),
    /** 绑定 Agent 名称（T-135 卡片次行「项目 · Agent」展示；NULL = 存量未绑定/Agent 已删） */
    agent_name: z.string().nullable().default(null),
    match: z
      .object({ kind: z.enum(['topic', 'content']), snippet: z.string().nullable() })
      .nullable()
      .default(null),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type ChatSessionListItemDTO = z.infer<typeof ChatSessionListItemSchema>;

/** GET /api/chat/sessions 响应（active 优先 + updated_at 倒序，上限 CHAT_SESSION_LIST_LIMIT） */
export const ChatSessionsResponseSchema = z
  .object({
    sessions: z.array(ChatSessionListItemSchema).max(CHAT_SESSION_LIST_LIMIT),
  })
  .strict();

/**
 * 任务列表行 schema（T-90 列表瘦身，协议单一事实源）：GET /api/tasks 列表行返回的轻字段集合。
 * 排除 6 个重文本列（见 TASK_LIST_EXCLUDED_COLUMNS）——看板便签/归档页只读轻字段；
 * 重列仅详情接口 GET /api/tasks/:id 返回全行（T-98 起详情行 live_diff 全文同样剥离，
 * 改携 live_diff_files 清单元数据；全文仅 GET /api/tasks/:id/diff 按需返回）。
 * description 保留（编辑对话框预填依赖，体量小）。
 * hub listTasks 的显式列选择 = TASK_LIST_ROW_COLUMNS（由本 schema shape 派生），列集与契约同源防漂移。
 */
export const TaskListRowSchema = z
  .object({
    id: z.number().int(),
    public_id: PublicId,
    user_id: z.number().int(),
    project_id: z.number().int(),
    agent_id: z.number().int().nullable(),
    schedule_id: z.number().int().nullable(),
    followup_of: z.number().int().nullable(),
    parent_source: z.number().int().nullable(),
    chat_session_id: z.number().int().nullable(),
    kind: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    priority: z.enum(PRIORITIES),
    status: z.enum(TASK_STATUSES),
    permission_mode: z.string().nullable(),
    timeout_s: z.number().int().nullable(),
    max_budget_usd: z.number().nullable(),
    auto_commit_push: z.number().int(),
    session_id: z.string().nullable(),
    tokens_in: z.number().int().nullable(),
    tokens_out: z.number().int().nullable(),
    cost_usd: z.number().nullable(),
    num_turns: z.number().int().nullable(),
    live_diff_truncated: z.number().int().nullable(),
    live_diff_at: z.string().nullable(),
    archived_at: z.string().nullable(),
    starred_at: z.string().nullable(),
    created_at: z.string(),
    assigned_at: z.string().nullable(),
    requeue_attempts: z.number().int(),
    started_at: z.string().nullable(),
    finished_at: z.string().nullable(),
  })
  .strict();
export type TaskListRow = z.infer<typeof TaskListRowSchema>;

/** 列表行排除的重文本列（T-90）：详情接口 GET /api/tasks/:id 仍返回全行 */
export const TASK_LIST_EXCLUDED_COLUMNS = [
  'result_summary',
  'error',
  'model_usage_json',
  'diff_snapshot',
  'commits_json',
  'live_diff',
] as const;

/** SQL 显式列选择清单（hub repositories.listTasks）：由 schema shape 派生，列集与契约单一事实源 */
export const TASK_LIST_ROW_COLUMNS: readonly string[] = Object.keys(TaskListRowSchema.shape);

/* ---------- 实时 diff 清单元数据与按需 diff 详情（T-98：右栏清单化 + 弹窗按需加载） ---------- */

/** 实时 diff 文件清单条目：path + 增删行数元数据（不含 diff 全文——下行帧与详情 REST 只传清单） */
export const LiveDiffFileSchema = z
  .object({
    path: z.string().min(1).max(500),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  })
  .strict();
export type LiveDiffFile = z.infer<typeof LiveDiffFileSchema>;

/**
 * GET /api/tasks/:publicId/diff 响应（T-98 按需 diff 详情，一套接口两态通用）：
 * 执行中回 tasks.live_diff 快照全文、终态回 diff_snapshot 权威成果；
 * truncated = 执行中快照超 LIVE_DIFF_MAX_BYTES 被截断（终态权威成果恒 false）；
 * updated_at = 快照/成果落库时刻（执行中=live_diff_at、终态=finished_at，无则 null）。
 * 仅弹窗打开期间按需调用（WS 帧/详情 REST 均已瘦身，不再携带全文）。
 */
export const TaskDiffResponseSchema = z
  .object({
    diff: z.string().max(DIFF_MAX),
    truncated: z.boolean(),
    updated_at: z.string().nullable(),
  })
  .strict();
export type TaskDiffResponse = z.infer<typeof TaskDiffResponseSchema>;