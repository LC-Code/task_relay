/** 行类型（architecture §3 数据模型） */

export interface UserRow {
  id: number;
  email: string;
  password_hash: string;
  name: string;
  role: 'admin' | 'user';
  status: 'pending' | 'active' | 'disabled';
  token_version: number;
  created_at: string;
}

export interface ProjectRow {
  id: number;
  user_id: number;
  name: string;
  repo_path: string;
  base_branch: string;
  /** 合入分支（T-114）：NULL → 有效值取 base_branch（合回主分支=现状语义） */
  merge_branch: string | null;
  /** 项目级测试门命令（T-114）：合并前 worktree 内执行；NULL → 跳过测试门 */
  test_command: string | null;
  /** T-131 远程仓库地址清单（JSON 数组字符串；首=主地址；NULL/损坏=未登记，parseRemoteList 兜底） */
  remotes_json: string | null;
  color: string;
  description: string | null;
  created_at: string;
}

export interface AgentRow {
  id: number;
  user_id: number;
  project_id: number;
  name: string;
  description: string | null;
  location: string | null;
  executor_type: string;
  token_hash: string;
  /** AES-256-GCM 加密的明文 Key（用户决策：接入命令自动带入）；旧行可能为 null */
  token_enc: string | null;
  /** 默认工作目录（Web 侧配置；安装器 src 模式生成 config 用） */
  workdir: string | null;
  /** 权限模式（Web 侧配置；bypass/dontAsk/acceptEdits） */
  permission_mode: string;
  /** AES-256-GCM 加密的安装配置 blob（{env?, settings?}）；安装器拉取时解密 */
  install_config_enc: string | null;
  key_mask: string;
  allowed_workdirs: string; // JSON
  /** T-131 Web 端手动覆盖的本地仓库路径（优先于自报值；NULL = 无覆盖） */
  repo_path: string | null;
  /** T-131 agent config 自报的本地仓库路径（REST 上报通道；NULL = 从未自报） */
  repo_path_self: string | null;
  /** T-131 最近一次自报的弱校验警告（JSON 数组字符串；不匹配仅警告不阻断） */
  repo_path_warnings: string | null;
  max_concurrency: number;
  status: 'online' | 'offline';
  last_seen_at: string | null;
  version: string | null;
  /** hello 能力声明（JSON 数组字符串；NULL=旧 agent 无 caps → 仅手动升级路径） */
  caps_json: string | null;
  /** 升级推送状态机（NULL/AGENT_UPGRADE_STATES；docs/agent-upgrade.md §6） */
  upgrade_state: string | null;
  /** 状态详情 JSON（deferred {running,chat} / failed {stage,error} / done {version}） */
  upgrade_state_json: string | null;
  done_count: number;
  created_at: string;
}

export interface TaskRow {
  id: number;
  public_id: string;
  user_id: number;
  project_id: number;
  agent_id: number | null;
  schedule_id: number | null;
  followup_of: number | null;
  parent_source: number | null;
  /** 需求沟通聊天会话 id（建任务时烘入沟通上下文；无聊天为 null） */
  chat_session_id: number | null;
  kind: string;
  title: string;
  description: string | null;
  priority: string;
  status: string;
  permission_mode: string | null;
  timeout_s: number | null;
  max_budget_usd: number | null;
  auto_commit_push: number;
  session_id: string | null;
  result_summary: string | null;
  error: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  num_turns: number | null;
  model_usage_json: string | null;
  diff_snapshot: string | null;
  commits_json: string | null;
  /** 执行中实时 diff 快照（T-79 乙）：agent task_live_diff 帧最新态；终态清空（以 diff_snapshot 为准） */
  live_diff: string | null;
  live_diff_truncated: number | null;
  live_diff_at: string | null;
  /** 待确认停留起点（T-110 统计看板）：进 waiting_confirm 写、离开清空；重入重新计时 */
  waiting_since: string | null;
  /** 状态流转记录（T-110 时间构成聚合）：{from,to,at} 数组 JSON；存量任务 NULL */
  state_log_json: string | null;
  archived_at: string | null;
  starred_at: string | null;
  created_at: string;
  assigned_at: string | null;
  /** assigned 僵尸自动回队重派计数（达上限 → failed 浮出人工；bugreport §6.2） */
  requeue_attempts: number;
  started_at: string | null;
  finished_at: string | null;
}

export interface MessageRow {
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

/** 需求沟通聊天会话行（chat_sessions 表） */
export interface ChatSessionRow {
  id: number;
  user_id: number;
  project_id: number;
  /** 最近一轮 Agent CLI 会话 id（resume 接续；executor_error 失败后清空防死会话卡死） */
  session_id: string | null;
  status: 'active' | 'converted' | 'closed';
  /** 「从对话生成」最新成功产物 JSON {"title","description"}（无/解析失败为 null） */
  summary_json: string | null;
  /** 接续源任务内部 id（null=普通新建聊天；创建时归属+同项目校验，首轮 prompt 烘入源任务上下文） */
  source_task_id: number | null;
  /** 绑定派发 Agent 内部 id（T-135：创建指定/离线回退更新；存量 NULL=未绑定） */
  agent_id: number | null;
  created_at: string;
  updated_at: string;
}

/** 聊天消息行（chat_messages 表） */
export interface ChatMessageRow {
  id: number;
  chat_session_id: number;
  role: 'user' | 'agent' | 'system';
  kind: 'message' | 'summarize_request' | 'summary' | 'task_progress' | 'question';
  content: string;
  status: 'pending' | 'replied' | 'failed' | 'cancelled';
  error: string | null;
  /** 编辑重发时间戳（T-137：用户消息原址覆盖重发后落 now；未编辑/非用户行 null） */
  edited_at: string | null;
  /** 用户随消息上传的图片元数据 JSON 数组 [{id,filename,mime_type,size}]（无图 null） */
  attachments_json: string | null;
  /** 任务进度里程碑（T-γ CHAT_MILESTONES：started/complete/failed/cancelled；
   *  仅 kind=task_progress 行携带，其余 null） */
  milestone: string | null;
  /** 执行中指令注入生命周期（T-δ CHAT_INJECT_STATES；仅伴随会话绑定非终态任务期间的用户行，其余 null） */
  inject_state: string | null;
  /** 判定回合产物 JSON {"verdict","reason","suggestion?"}（inject_state≥confirm 行携带；无 null） */
  verdict_json: string | null;
  /** 提问选项数组 JSON ["甲","乙"]（T-116：仅 kind=question 行携带；无选项/其余 null） */
  options_json: string | null;
  /** 回合 SDK modelUsage JSON（T-125 对话 token 上报：与任务侧 tasks.model_usage_json 同形；
   *  历史回合/未携 usage 的回合格局 null） */
  model_usage_json: string | null;
  /** 进度行归属任务编号（T-127：仅 kind=task_progress 行携带——hub 固定事件/agent 上报两通道
   *  落库写入；历史旧行 null → 前端回退解析 content 前缀） */
  task_public_id: string | null;
  created_at: string;
}

/** 工作报告 AI 总结行（report_summaries 表，T-138：缓存 + 回合状态） */
export interface ReportSummaryRow {
  id: number;
  user_id: number;
  /** 筛选范围指纹（scopeKeyOf 生成；同 user 内裁定缓存命中） */
  scope_key: string;
  scope: string;
  from_day: string | null;
  to_day: string | null;
  project_id: number | null;
  agent_id: number | null;
  /** 实际派发叙述的 Agent id（回传归属校验用） */
  dispatch_agent_id: number | null;
  status: 'pending' | 'ready' | 'failed';
  /** AI 叙述正文（Markdown；ready 行携带） */
  result: string | null;
  /** 失败原因码（failed 行携带：timeout / agent chat_fail reason 等） */
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskEventRow {
  id: number;
  task_id: number;
  seq: number;
  type: string;
  payload: string; // JSON
  created_at: string;
}

export interface ArtifactRow {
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

export interface UploadRow {
  id: number;
  user_id: number;
  filename: string;
  mime_type: string;
  size: number;
  storage_path: string;
  sha256: string;
  created_at: string;
}

export interface ScheduleRow {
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

export interface AuditLogRow {
  id: number;
  actor_id: number | null;
  actor_type: string;
  action: string;
  target: string | null;
  ip: string | null;
  ts: string;
}

export interface WechatBindingRow {
  id: number;
  user_id: number;
  openid: string;
  created_at: string;
}

export interface CreateTaskInput {
  user_id: number;
  project_id: number;
  title: string;
  description: string | null;
  priority: string;
  permission_mode: string | null;
  timeout_s: number | null;
  max_budget_usd: number | null;
  auto_commit_push: number;
  followup_of: number | null;
  parent_source: number | null;
  /** 需求沟通聊天会话 id（服务层校验归属后写入；无聊天为 null） */
  chat_session_id?: number | null;
  /** 指定执行 Agent 内部 id（T-135：服务层校验归属+同项目后写入；无指定为 null——派发不限 Agent） */
  agent_id?: number | null;
}

export interface CreateAgentInput {
  user_id: number;
  project_id: number;
  name: string;
  token_hash: string;
  token_enc?: string | null;
  key_mask: string;
  allowed_workdirs: string[];
  max_concurrency: number;
  description?: string | null;
  location?: string | null;
}

export interface CreateProjectInput {
  user_id: number;
  name: string;
  /** T-131 可选回退缺省（'' = 未配置；Agent 未自报本地路径时的缺省工作目录） */
  repo_path?: string;
  /** T-131 远程仓库地址清单 JSON（序列化后落库；缺省 NULL = 未登记） */
  remotes_json?: string | null;
  base_branch: string;
  /** 合入分支（T-114）；缺省 NULL → 有效值取 base_branch */
  merge_branch?: string | null;
  /** 项目级测试门命令（T-114）；缺省 NULL → 跳过测试门 */
  test_command?: string | null;
  color?: string;
  description?: string | null;
}

export interface CreateScheduleInput {
  user_id: number;
  project_id: number;
  agent_id: number | null;
  name: string;
  cron: string;
  timezone: string;
  prompt_template: string;
  enabled: number;
}

export interface InsertMessageInput {
  task_id: number;
  author_type: 'system' | 'user' | 'agent';
  author_id: number | null;
  kind: 'comment' | 'question' | 'result' | 'status';
  content: string;
  options: string[] | null;
  meta: Record<string, unknown> | null;
}

export interface InsertArtifactInput {
  task_id: number;
  user_id: number;
  filename: string;
  title: string | null;
  kind: string;
  mime_type: string;
  size: number;
  storage_path: string;
  sha256: string;
}

export interface InsertAuditLogInput {
  actor_id: number | null;
  actor_type: string;
  action: string;
  target: string | null;
  ip: string | null;
}

/* ---------- notifications（系统通知模块） ---------- */

export interface NotificationRow {
  id: number;
  user_id: number;
  task_id: number | null;
  type: string;
  body: string | null;
  read_at: string | null;
  created_at: string;
}

export interface InsertNotificationInput {
  user_id: number;
  task_id: number | null;
  type: string;
  body: string | null;
}

/** 列表 DTO 行：通知行 + 任务导航字段（LEFT JOIN tasks；悬空引用 → null） */
export interface NotificationListItem extends NotificationRow {
  task_public_id: string | null;
  task_title: string | null;
}