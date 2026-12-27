import type { NotificationType, Priority, TaskStatus } from '@taskrelay/shared';

export type { Priority, TaskStatus, NotificationType };

/* ---------- 统计看板（T-110）：DTO 契约以 shared 为单一事实源 ---------- */
export type {
  StatsOverview,
  StatsRange,
  StatsScope,
  StatsSummary,
  StatsDailyRow,
  StatsTokens,
  FailureCategory,
  TimeCompositionKey,
} from '@taskrelay/shared';

/* ---------- 工作报告（T-138）：DTO 契约以 shared 为单一事实源 ---------- */
export type { WorkReport, ReportTaskItem, WorkReportOverview, ReportSummaryResponse, ReportSummaryStatus } from '@taskrelay/shared';

export interface AuthUser {
  id: number;
  email: string;
  name: string;
  role: 'admin' | 'user';
}

export interface RegisteredUser extends AuthUser {
  status: 'pending' | 'active' | 'disabled';
}

export interface LoginResponse {
  token: string;
  user: AuthUser;
}

/** 行类型镜像 hub db/types.ts（REST 原样下发） */
export interface Project {
  id: number;
  user_id: number;
  name: string;
  repo_path: string;
  base_branch: string;
  /** 合入分支（T-114 worktree 隔离）：null/缺省 → 有效值取 base_branch（合回主分支=现状语义）。
   *  可选声明：hub SELECT * 恒下发，可选仅防旧 fixture/第三方 harness 类型破面 */
  merge_branch?: string | null;
  /** 项目级测试门命令（T-114）：null/缺省 → 合并前跳过测试门 */
  test_command?: string | null;
  color: string;
  description: string | null;
  /** T-131 远程仓库地址清单（有序：首=主地址，其余镜像/多协议回退序；hub 解析列下发） */
  remotes?: string[];
  created_at: string;
}

export interface Agent {
  id: number;
  user_id: number;
  project_id: number;
  name: string;
  description: string | null;
  location: string | null;
  executor_type: string;
  key_mask: string;
  allowed_workdirs: string;
  max_concurrency: number;
  /** 默认工作目录（中枢侧配置；安装器生成 config 用） */
  workdir?: string | null;
  /** T-131 本地仓库路径 Web 手动覆盖（优先于自报值；null = 无覆盖） */
  repo_path?: string | null;
  /** T-131 agent config 自报的本地仓库路径（REST 上报；null = 从未自报） */
  repo_path_self?: string | null;
  /** T-131 最近一次自报的弱校验警告（不匹配仅警告不阻断） */
  repo_path_warnings?: string[];
  permission_mode?: 'bypass' | 'dontAsk' | 'acceptEdits';
  status: 'online' | 'offline';
  last_seen_at: string | null;
  version: string | null;
  /** 升级可见性（docs/agent-upgrade.md §4 一期）：hub 基线比对结果；ahead=本地开发版，unknown=从未连接/基线缺失 */
  upgrade_status?: 'latest' | 'behind' | 'ahead' | 'unknown';
  /** needs_upgrade = upgrade_status === 'behind'（落后待升级） */
  needs_upgrade?: boolean;
  /** 升级推送状态机（§6 二期）：pushed=已下发 / accepted=已受理 drain / draining=等待在跑工作 /
   *  done=升级完成待重连 / failed=升级失败；null/undefined=无推送进行中 */
  upgrade_state?: 'pushed' | 'accepted' | 'draining' | 'done' | 'failed' | null;
  /** 状态详情（draining → running/chat 等待清单；failed → stage/error；done → version） */
  upgrade_info?: {
    running?: string[];
    chat?: number;
    stage?: 'download' | 'verify' | 'swap' | 'deps' | 'rollback' | 'restart';
    error?: string;
    version?: string;
  } | null;
  /** 能力声明（§5）：含 'upgrade' = 可推送升级/支持取消回滚；旧 agent 无此声明 → 仅手动路径 */
  caps?: string[];
  done_count: number;
  created_at: string;
}

export interface Task {
  id: number;
  public_id: string;
  user_id: number;
  project_id: number;
  agent_id: number | null;
  schedule_id: number | null;
  followup_of: number | null;
  parent_source: number | null;
  /** 需求沟通会话（伴随频道，T-β）：会话页互链入口 #/chats/:id；0.x 旧 hub 无此字段容错 */
  chat_session_id?: number | null;
  kind: string;
  title: string;
  description: string | null;
  priority: Priority;
  status: TaskStatus;
  timeout_s: number | null;
  max_budget_usd: number | null;
  auto_commit_push: number;
  session_id: string | null;
  /** T-90 列表瘦身：GET /api/tasks 列表行不再含重文本列（缺失=undefined）；
   *  详情接口 GET /api/tasks/:id 返回全行（重列必在）。消费方一律按可缺失容错 */
  result_summary?: string | null;
  error?: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  num_turns: number | null;
  model_usage_json?: string | null;
  diff_snapshot?: string | null;
  commits_json?: string | null;
  /** 执行中实时 diff 文件清单元数据（T-98 帧瘦身）：path/±行数清单，全文按需走
   *  GET /api/tasks/:id/diff；旧 hub 缺列容错 */
  live_diff_files?: LiveDiffFile[] | null;
  live_diff_truncated?: number | boolean | null;
  live_diff_at?: string | null;
  archived_at: string | null;
  starred_at: string | null;
  created_at: string;
  assigned_at: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface Message {
  id: number;
  task_id: number;
  author_type: 'system' | 'user' | 'agent';
  author_id: number | null;
  kind: 'comment' | 'question' | 'result' | 'status';
  content: string;
  options_json: string | null;
  meta_json: string | null;
  created_at: string;
}

export interface TaskEvent {
  id: number;
  task_id: number;
  seq: number;
  type: string;
  payload: string; // JSON 字符串
  created_at: string;
}

export interface Artifact {
  id: number;
  task_id: number;
  user_id: number;
  filename: string;
  title: string | null;
  kind: string;
  mime_type: string;
  size: number;
  storage_path: string;
  sha256: string;
  created_at: string;
}

export interface Schedule {
  id: number;
  user_id: number;
  project_id: number;
  agent_id: number | null;
  name: string;
  cron: string;
  timezone: string;
  prompt_template: string;
  enabled: number;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
}

export interface AuditLog {
  id: number;
  actor_id: number | null;
  actor_type: string;
  action: string;
  target: string | null;
  ip: string | null;
  ts: string;
}

/** 任务链条节点（与 shared TaskChainNodeSchema 对齐）：followup_of 谱系导航 DTO */
export interface TaskChainNode {
  public_id: string;
  title: string;
  status: TaskStatus;
  created_at: string;
  /** 源任务 public 编号；null = 链头（或悬空/跨用户引用不可解析） */
  followup_of: string | null;
}

export interface TaskDetail {
  task: Task;
  messages: Message[];
  artifacts: Artifact[];
  /** 接续谱系（祖先 → 当前 → 后代）；旧版 hub 响应可能缺失 → 消费侧需容错 */
  chain: TaskChainNode[];
}

/** 实时 diff 文件清单条目（shared LiveDiffFileSchema 镜像，T-98）：path + 增删行数，无 diff 全文 */
export interface LiveDiffFile {
  path: string;
  additions: number;
  deletions: number;
}

/** GET /api/tasks/:publicId/diff 响应（T-98 按需 diff 详情）：执行中回 live_diff 快照全文、
 *  终态回 diff_snapshot 权威成果；仅「变更详情」弹窗打开期间调用 */
export interface TaskDiff {
  diff: string;
  truncated: boolean;
  updated_at: string | null;
}

export interface MessagesPage {
  messages: Message[];
  last_id: number | null;
}

/** 系统通知（与 shared NotificationSchema 对齐）：任务关键状态事件 → 通知中心 */
export interface Notification {
  id: number;
  type: NotificationType;
  /** 跳转导航字段（LEFT JOIN tasks）；null = 悬空引用，退化为纯文本 */
  task_public_id: string | null;
  task_title: string | null;
  body: string | null;
  /** null = 未读 */
  read_at: string | null;
  created_at: string;
}

/** GET /api/notifications 响应（与 shared NotificationsResponseSchema 对齐） */
export interface NotificationListResponse {
  notifications: Notification[];
  unread_count: number;
}

/* ---------- 请求 DTO（与 hub zod schema 对齐，.strict() → 只发送提供的键） ---------- */

export interface CreateTaskInput {
  project_id: number;
  title: string;
  description?: string;
  priority?: Priority;
  auto_commit_push?: boolean;
  followup_of?: string;
  parent_source?: string;
  /** 预上传图片 id（POST /api/uploads 返回）；建任务时转写为任务附件 */
  image_ids?: number[];
  /** 需求沟通聊天会话 id：建任务时沟通记录烘入执行上下文，会话转为任务伴随频道保持 active（T-β） */
  chat_session_id?: number;
  /** 指定执行 Agent（T-135）：须本项目在线 Agent；其离线任务排队等待不回落；缺省 = 系统自选 */
  agent_id?: number;
}

/* ---------- 需求沟通聊天（REST 镜像 shared dto.ts Chat*Schema） ---------- */

export interface ChatSummary {
  title: string;
  description: string;
}

/** 聊天会话状态（T-β 全生命周期）：active=活跃（未绑定永活可转化/绑定期=伴随频道）；
 *  converted=已转化归档（绑定任务 done/failed 后，只读+接续入口）；closed=已结束（人工弃置，只读） */
export type ChatSessionStatus = 'active' | 'converted' | 'closed';

/** 会话绑定任务引用（互链）：converted 徽章「已转化 T-xx」+ 接续入口 / active 伴随标识 */
export interface ChatSessionTaskRef {
  public_id: string;
  status: TaskStatus;
}

export interface ChatSession {
  id: number;
  project_id: number;
  status: ChatSessionStatus;
  /** 绑定任务引用（互链；无绑定 = null；旧 hub 缺省容错） */
  task?: ChatSessionTaskRef | null;
  /** 绑定任务链（T-80 接续复活）：历史绑定任务按 followup_of 串接（祖先→链尾=当前绑定）；
   *  会话头接续链条渲染数据源；旧 hub 无此字段容错为 undefined */
  task_chain?: ChatSessionTaskRef[];
  /** 最近一轮 Agent CLI 会话（Hub 内部接续用；Web 只读展示） */
  session_id: string | null;
  /** 「从对话生成」最新成功产物（未生成/解析失败为 null） */
  summary: ChatSummary | null;
  created_at: string;
  updated_at: string;
}

/** 聊天图片附件元数据（shared ChatImageAttachmentSchema 镜像；GET /api/uploads/:id 取 blob 显示。
 *  可选：旧 hub 无此字段；建任务转存后 uploads 行删除 → 拉取 404 时占位回落） */
export interface ChatImageAttachment {
  id: number;
  filename: string;
  mime_type: string;
  size: number;
}

export interface ChatMessage {
  id: number;
  role: 'user' | 'agent' | 'system';
  /** message=常规对话；summarize_request/summary=总结元回合（面板不直显请求行）；
   *  task_progress=任务进度（T-γ：伴随会话「任务进度卡片」，纯下行不参与回合）；
   *  tool_activity=回合内工具活动快照（T-102：仅 chat.event 实时下行的合成行 id=-(回合
   *  message_id)，永不落库——面板在帧处理层拦截、不入消息流）；
   *  question=Agent 待确认提问（T-116：选项按钮气泡，已答复态由前端派生） */
  kind: 'message' | 'summarize_request' | 'summary' | 'task_progress' | 'tool_activity' | 'question';
  content: string;
  /** pending=等待回复；replied=已回复；failed=失败；cancelled=回合被人类中断（T-137：
   *  用户行=中断标记；agent 行=不完整回复原文保留，页面折叠展示） */
  status: 'pending' | 'replied' | 'failed' | 'cancelled';
  error: string | null;
  /** 编辑重发时间戳（T-137：用户消息原址覆盖重发后携带——「已编辑」标记；旧 hub 缺省容错 null） */
  edited_at?: string | null;
  /** 用户随消息上传的图片（≤3；无图/旧 hub 为空或缺省） */
  attachments?: ChatImageAttachment[];
  /** 任务进度里程碑（T-γ：started/complete/failed/cancelled；仅 task_progress 行，
   *  其余 null；旧 hub 无此字段 → 缺省渲染通用卡片） */
  milestone?: string | null;
  /** 执行中指令注入生命周期（T-δ：judging 判定回合中/confirm 待确认/queued 待注入/
   *  injected 已注入/dropped 已作废/ignored 已忽略；仅伴随会话绑定非终态任务期间的用户行，
   *  其余 null；旧 hub 无此字段 → 无徽章零影响） */
  inject_state?: 'judging' | 'confirm' | 'queued' | 'injected' | 'dropped' | 'ignored' | null;
  /** 判定回合产物（T-δ：inject_state≥confirm 行携带；verdict=意图分类/reason=依据/
   *  suggestion=给用户的建议；其余 null） */
  verdict?: { verdict: string; reason: string; suggestion?: string } | null;
  /** 工具名（T-102：仅 kind=tool_activity 合成行携带；持久化行恒 null/缺省） */
  tool?: string | null;
  /** 提问选项数组 JSON ["甲","乙"]（T-116：仅 kind=question 行携带；无选项 null/缺省 →
   *  「（等待输入答复）」提示；旧 hub 无此字段 → 缺省容错） */
  options_json?: string | null;
  /** 进度行归属任务编号（T-127：仅 kind=task_progress 行携带——进度卡按行渲染任务链接；
   *  历史旧行 null/缺省 → 回退解析 content「任务 T-x」前缀；旧 hub 无此字段 → 缺省容错） */
  task_public_id?: string | null;
  created_at: string;
}

export interface ChatSessionResponse {
  session: ChatSession;
  messages: ChatMessage[];
  last_id: number | null;
  /** 中断按钮能力（T-137）：可派发 Agent 声明 chat_cancel cap → true；旧 hub 缺省容错 false */
  cancel_supported?: boolean;
}

/** 会话列表项（GET /api/chat/sessions；T-63 会话中心）：preview=最近一条对话消息单行截断 */
export interface ChatSessionListItem {
  id: number;
  project_id: number;
  status: ChatSessionStatus;
  /** 绑定任务引用（converted 徽章/接续入口 + active 伴随标识） */
  task?: ChatSessionTaskRef | null;
  summary: ChatSummary | null;
  /** 会话主题（T-115 列表卡片首行）：summary.title 优先，回退首条用户消息截断（旧 hub 缺省容错） */
  topic?: string | null;
  preview: string | null;
  message_count: number;
  /** 未读 Agent 回复数（T-115：last_read_message_id 之后 agent 回复行数；旧 hub 缺省容错） */
  unread_count?: number;
  /** 绑定派发 Agent 内部 id（T-135：chat_sessions.agent_id；存量/旧 hub 缺省容错 null） */
  agent_id?: number | null;
  /** 绑定 Agent 名称（T-135 卡片次行「项目 · Agent」；null/缺省 = 存量未绑定不显示 agent 段） */
  agent_name?: string | null;
  /** 搜索命中信息（T-81：仅 q 检索时非 null）——topic=主题命中（snippet null）；
   *  content=内容命中（snippet=命中片段）；未检索恒 null（旧 hub 缺省容错） */
  match?: { kind: 'topic' | 'content'; snippet: string | null } | null;
  created_at: string;
  updated_at: string;
}

/** PATCH /api/tasks/:publicId 输入（仅待领取任务可编辑）；description null = 清空描述 */
export interface UpdateTaskInput {
  title?: string;
  description?: string | null;
  priority?: Priority;
  project_id?: number;
  auto_commit_push?: boolean;
}

/** POST /api/uploads 返回：任务创建前的预上传图片元数据 */
export interface UploadedImage {
  id: number;
  filename: string;
  mime_type: string;
  size: number;
}

export interface ProjectInput {
  name: string;
  /** T-131 可选回退缺省（缺省/'' = 未配置；Agent 未自报本地路径时的缺省工作目录） */
  repo_path?: string;
  /** T-131 远程仓库地址清单（有序：首=主地址；只存 URL 不存凭据） */
  remotes?: string[];
  base_branch: string;
  /** 合入分支（T-114）：缺省 → 有效值取 base_branch */
  merge_branch?: string;
  /** 项目级测试门命令（T-114）：缺省 → 跳过测试门 */
  test_command?: string;
  color?: string;
  description?: string;
}

export interface AgentInput {
  name: string;
  project_id: number;
  description?: string;
  location?: string;
}

export interface ScheduleInput {
  name: string;
  cron: string;
  timezone: string;
  prompt_template: string;
  project_id: number;
  agent_id?: number | null;
}

export interface MessageReplyInput {
  content: string;
  option?: string;
}

export type PostMessageResult = { message: Message } | { answered: true };

/* ---------- 用户 WS 推送帧（protocol.ts USER_PUSH 的手写镜像） ---------- */

export type UserPushFrame =
  | { type: 'task.created'; task: Task } // Hub 实推完整 TaskRow（含 project_id 等）
  | { type: 'task.status'; task_id: string; status: TaskStatus }
  | {
      type: 'task.message';
      task_id: string;
      // Hub 实推完整 MessageRow（options_json/meta_json 均在）；轮询降级路径才是 MessageSummary 投影
      message: Message;
    }
  | { type: 'task.event'; task_id: string; seq: number; event_type: string; payload: Record<string, unknown> }
  | { type: 'task.artifact'; task_id: string; artifact: { id: number; filename: string; kind: string; size: number } }
  /** 执行中实时 diff 下行（T-79 乙；T-98 帧瘦身）：载荷=文件清单元数据（全文按需走 REST
   *  /diff）；断线重连走 REST 任务行（live_diff_files 清单）兜底 */
  | { type: 'task.live_diff'; task_id: string; files: LiveDiffFile[]; truncated: boolean; updated_at: string }
  | { type: 'agent.status'; agent_id: string; status: 'online' | 'offline'; last_seen_at: string | null }
  | { type: 'schedule.fired'; schedule_id: number; task_id: string }
  /** 聊天消息实时下行（P1 第 8 帧）：载荷=落库消息行；REST 轮询保留作断线重连兜底 */
  | { type: 'chat.event'; session_id: number; message: ChatMessage };

export interface WsTicket {
  ticket: string;
  expires_in: number;
}