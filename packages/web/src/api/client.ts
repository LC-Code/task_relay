import type {
  Agent,
  AgentInput,
  Artifact,
  AuditLog,
  AuthUser,
  ChatMessage,
  ChatSession,
  ChatSessionListItem,
  ChatSessionResponse,
  CreateTaskInput,
  LoginResponse,
  Message,
  MessageReplyInput,
  MessagesPage,
  NotificationListResponse,
  PostMessageResult,
  Project,
  ProjectInput,
  RegisteredUser,
  Schedule,
  ScheduleInput,
  ReportSummaryResponse,
  StatsOverview,
  StatsRange,
  StatsScope,
  Task,
  TaskDetail,
  TaskDiff,
  TaskEvent,
  UpdateTaskInput,
  UploadedImage,
  WorkReport,
  WsTicket,
} from './types';

export const TOKEN_KEY = 'taskrelay_token';
export const UNAUTHORIZED_EVENT = 'taskrelay:unauthorized';

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* 隐私模式等存储不可用：会话仅存内存 */
  }
}

export function clearStoredToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiClientOptions {
  /** 默认同源（dev 走 vite proxy /api → Hub）；可用 VITE_API_BASE 覆盖 */
  baseUrl?: string;
}

interface RequestOpts {
  /** 登录/注册等公开端点：401 不触发会话清除与跳转 */
  noAuthRedirect?: boolean;
}

/** 剔除 undefined/null/'' 键（后端 DTO 全部 .strict()，多余键会 400） */
function compact<T extends Record<string, unknown>>(input: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && value !== null && value !== '') out[key] = value;
  }
  return out as Partial<T>;
}

export class ApiClient {
  private readonly baseUrl: string;

  constructor(opts: ApiClientOptions = {}) {
    const envBase = (import.meta.env.VITE_API_BASE as string | undefined) ?? '';
    this.baseUrl = opts.baseUrl ?? envBase;
  }

  private async request<T>(method: string, path: string, body?: unknown, opts: RequestOpts = {}): Promise<T> {
    const headers: Record<string, string> = {};
    const token = getStoredToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return undefined as T;
    if (!res.ok) {
      let code = String(res.status);
      try {
        const data = (await res.json()) as { error?: unknown };
        if (typeof data?.error === 'string' && data.error) code = data.error;
      } catch {
        /* 非 JSON 错误体：用 status 兜底 */
      }
      if (res.status === 401 && !opts.noAuthRedirect) {
        clearStoredToken();
        window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
      }
      throw new ApiError(code, res.status, code);
    }
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  /* ---------- auth ---------- */

  async login(email: string, password: string): Promise<LoginResponse> {
    return this.request<LoginResponse>('POST', '/api/auth/login', { email, password }, { noAuthRedirect: true });
  }

  async register(email: string, password: string, name: string): Promise<{ user: RegisteredUser }> {
    return this.request<{ user: RegisteredUser }>('POST', '/api/auth/register', { email, password, name }, { noAuthRedirect: true });
  }

  async me(): Promise<AuthUser> {
    const res = await this.request<{ user: AuthUser }>('GET', '/api/auth/me');
    return res.user;
  }

  async logout(): Promise<void> {
    await this.request<void>('POST', '/api/auth/logout', {});
  }

  /** 修改本人密码（hub 校验旧密码；成功后 bumpTokenVersion 使全部旧会话失效 → 调用方须引导重新登录） */
  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    await this.request<void>('POST', '/api/auth/password', { old_password: oldPassword, new_password: newPassword });
  }

  /* ---------- ws ticket ---------- */

  async wsTicket(): Promise<WsTicket> {
    return this.request<WsTicket>('POST', '/api/ws/ticket', {});
  }

  /* ---------- projects ---------- */

  async listProjects(): Promise<Project[]> {
    const res = await this.request<{ projects: Project[] }>('GET', '/api/projects');
    return res.projects;
  }

  async createProject(input: ProjectInput): Promise<Project> {
    const res = await this.request<{ project: Project }>('POST', '/api/projects', compact({ ...input }));
    return res.project;
  }

  /* ---------- agents ---------- */

  async listAgents(): Promise<Agent[]> {
    const res = await this.request<{ agents: Agent[] }>('GET', '/api/agents');
    return res.agents;
  }

  async createAgent(input: AgentInput): Promise<{ agent: Agent; token: string }> {
    return this.request<{ agent: Agent; token: string }>('POST', '/api/agents', compact({ ...input }));
  }

  async deleteAgent(id: number): Promise<void> {
    await this.request<void>('DELETE', `/api/agents/${id}`);
  }

  /** 轮换 Agent Key：旧 Key 立即失效，新 token 一次性返回 */
  async resetAgentKey(id: number): Promise<{ token: string }> {
    return this.request<{ token: string }>('POST', `/api/agents/${id}/reset-key`);
  }

  /** 属主取回加密落库的 Key（接入命令自动带入；加密存储上线前的旧行 409 token_not_recoverable） */
  async getAgentToken(id: number): Promise<string> {
    const res = await this.request<{ token: string }>('GET', `/api/agents/${id}/token`);
    return res.token;
  }

  /** 编辑项目（name/repo_path/remotes/base_branch/merge_branch/test_command/color/description 白名单字段） */
  async updateProject(
    id: number,
    patch: {
      name?: string;
      repo_path?: string | null;
      /** T-131 远程地址清单整体覆盖（null/空数组 = 清空） */
      remotes?: string[] | null;
      base_branch?: string;
      merge_branch?: string | null;
      test_command?: string | null;
      color?: string | null;
      description?: string | null;
    },
  ): Promise<Project> {
    const res = await this.request<{ project: Project }>('PATCH', `/api/projects/${id}`, patch);
    return res.project;
  }

  /** 删除项目（被 agents/tasks/schedules 引用时 hub 返回 409 project_in_use） */
  async deleteProject(id: number): Promise<void> {
    await this.request<void>('DELETE', `/api/projects/${id}`);
  }

  /** 写 agent 安装配置（workdir/permission_mode 明文；env/settings 中枢加密存储） */
  async updateAgentInstallConfig(
    id: number,
    payload: {
      workdir?: string | null;
      permission_mode?: 'bypass' | 'dontAsk' | 'acceptEdits';
      env?: Record<string, string>;
      settings?: Record<string, unknown>;
    },
  ): Promise<void> {
    await this.request<void>('PUT', `/api/agents/${id}/install-config`, payload);
  }

  /** 编辑 Agent（name/project_id/description/location/max_concurrency/repo_path 白名单字段） */
  async updateAgent(
    id: number,
    patch: {
      name?: string;
      project_id?: number;
      description?: string | null;
      location?: string | null;
      max_concurrency?: number;
      /** T-131 本地仓库路径 Web 覆盖（null = 清除覆盖回落自报链） */
      repo_path?: string | null;
    },
  ): Promise<Agent> {
    const res = await this.request<{ agent: Agent }>('PATCH', `/api/agents/${id}`, patch);
    return res.agent;
  }

  /** T-131 手动重 clone 兜底：hub 下发 repo_sync 帧（agent 幂等 ensureRepo）；
   *  离线/清单缺/workdir 缺 → hub 409（error 码原文浮出） */
  async recloneAgent(id: number): Promise<void> {
    await this.request<{ ok: boolean }>('POST', `/api/agents/${id}/reclone`, {});
  }

  /* ---------- tasks ---------- */

  /** 任务列表；缺省不发参数=排除归档（看板语义）。archived=true → 仅归档任务（归档区）。
   *  T-90 瘦身：列表行不含重文本列（result_summary/error/model_usage_json/diff_snapshot/
   *  commits_json/live_diff，Task 中为可选字段）；重列走详情接口 GET /api/tasks/:id。
   *  hub 侧已显式映射 'true'/'false' 字符串；false 与缺省同义（排除归档），故仅在 true 时发参数 */
  async listTasks(opts: { archived?: boolean } = {}): Promise<Task[]> {
    const query = new URLSearchParams();
    if (opts.archived === true) query.set('archived', 'true');
    const qs = query.toString();
    const res = await this.request<{ tasks: Task[] }>('GET', `/api/tasks${qs ? `?${qs}` : ''}`);
    return res.tasks;
  }

  async createTask(input: CreateTaskInput): Promise<Task> {
    const res = await this.request<{ task: Task }>('POST', '/api/tasks', compact({ ...input }));
    return res.task;
  }

  /** 编辑任务（仅待领取；409 not_editable）。不经 compact()——null 是清空描述的合法值须保留；仅剔除 undefined 键（后端 strict schema） */
  async updateTask(publicId: string, patch: UpdateTaskInput): Promise<Task> {
    const body: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) body[key] = value;
    }
    const res = await this.request<{ task: Task }>('PATCH', `/api/tasks/${encodeURIComponent(publicId)}`, body);
    return res.task;
  }

  /** 预上传图片（multipart；仅图片魔数由 Hub 侧校验）。错误处理对齐 request()：401 清会话并跳转 */
  async uploadImage(file: Blob, filename?: string): Promise<UploadedImage> {
    const form = new FormData();
    form.set('file', file, filename ?? 'image.png');
    const headers: Record<string, string> = {};
    const token = getStoredToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${this.baseUrl}/api/uploads`, { method: 'POST', headers, body: form });
    if (!res.ok) {
      let code = String(res.status);
      try {
        const data = (await res.json()) as { error?: unknown };
        if (typeof data?.error === 'string' && data.error) code = data.error;
      } catch {
        /* 非 JSON 错误体：用 status 兜底 */
      }
      if (res.status === 401) {
        clearStoredToken();
        window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
      }
      throw new ApiError(code, res.status, code);
    }
    const data = (await res.json()) as { upload: UploadedImage };
    return data.upload;
  }

  async getTask(publicId: string): Promise<TaskDetail> {
    return this.request<TaskDetail>('GET', `/api/tasks/${encodeURIComponent(publicId)}`);
  }

  /** 按需 diff 详情（T-98）：执行中回 live_diff 快照全文、终态回 diff_snapshot；
   *  仅「变更详情」弹窗打开期间调用（10s 轮询与 agent 上行节流对齐，关闭即停） */
  async getTaskDiff(publicId: string): Promise<TaskDiff> {
    return this.request<TaskDiff>('GET', `/api/tasks/${encodeURIComponent(publicId)}/diff`);
  }

  /** 取消任务；rollback=true →「取消并回滚」（docs/agent-upgrade.md §9：工作区恢复执行前基线，
   *  已推送提交 revert）。仅 running/waiting_confirm 有回滚意义；agent 无 caps → 409 rollback_unsupported。 */
  async cancelTask(publicId: string, opts?: { rollback?: boolean }): Promise<{ wasRunning: boolean; rollback?: boolean }> {
    return this.request<{ wasRunning: boolean; rollback?: boolean }>(
      'POST',
      `/api/tasks/${encodeURIComponent(publicId)}/cancel`,
      opts?.rollback ? { rollback: true } : {},
    );
  }

  /** 强制升级（docs/agent-upgrade.md §8）：取消在跑/待确认任务 + 推送 upgrade{force:true}；
   *  agent 中断 executor → 回滚更改 → 回滚成功才换包重启。409：agent_offline/upgrade_unsupported/nothing_to_upgrade。 */
  async forceUpgrade(agentId: number): Promise<{ ok: boolean; cancelled: string[] }> {
    return this.request<{ ok: boolean; cancelled: string[] }>('POST', `/api/agents/${agentId}/force-upgrade`, {});
  }

  /** 清除 agent 本地附件缓存（T-113）：hub 下发 cache_clear 帧等 ack 收敛；
   *  404 非属主/不存在；409 agent_offline / cache_clear_unsupported；502 清除失败；504 ack 超时 */
  async clearCache(agentId: number): Promise<{ ok: boolean; freed_bytes: number }> {
    return this.request<{ ok: boolean; freed_bytes: number }>('POST', `/api/agents/${agentId}/clear-cache`, {});
  }

  async requeueTask(publicId: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('POST', `/api/tasks/${encodeURIComponent(publicId)}/requeue`, {});
  }

  /** 归档（仅终止态任务；409 not_terminal / already_archived） */
  async archiveTask(publicId: string): Promise<Task> {
    const res = await this.request<{ task: Task }>('POST', `/api/tasks/${encodeURIComponent(publicId)}/archive`, {});
    return res.task;
  }

  /** 解档（重新放入看板；409 not_archived） */
  async unarchiveTask(publicId: string): Promise<Task> {
    const res = await this.request<{ task: Task }>('POST', `/api/tasks/${encodeURIComponent(publicId)}/unarchive`, {});
    return res.task;
  }

  async followupTask(publicId: string, input: { title?: string; description?: string } = {}): Promise<Task> {
    const res = await this.request<{ task: Task }>('POST', `/api/tasks/${encodeURIComponent(publicId)}/followup`, compact({ ...input }));
    return res.task;
  }

  async postMessage(publicId: string, input: MessageReplyInput): Promise<PostMessageResult> {
    return this.request<PostMessageResult>('POST', `/api/tasks/${encodeURIComponent(publicId)}/messages`, compact({ ...input }));
  }

  async listMessages(publicId: string, after?: number, limit?: number): Promise<MessagesPage> {
    const query = new URLSearchParams();
    if (after !== undefined) query.set('after', String(after));
    if (limit !== undefined) query.set('limit', String(limit));
    const qs = query.toString();
    return this.request<MessagesPage>('GET', `/api/tasks/${encodeURIComponent(publicId)}/messages${qs ? `?${qs}` : ''}`);
  }

  async listEvents(publicId: string, afterSeq?: number): Promise<TaskEvent[]> {
    const qs = afterSeq !== undefined ? `?after_seq=${afterSeq}` : '';
    const res = await this.request<{ events: TaskEvent[] }>('GET', `/api/tasks/${encodeURIComponent(publicId)}/events${qs}`);
    return res.events;
  }

  /* ---------- chat（需求沟通聊天；实时性 = chat.event WS 帧 + 轮询兜底） ---------- */

  /** 会话列表（T-63 会话中心）：属主全部会话（active 优先 + updated_at 倒序）；
   *  过滤 project_id / status=active|converted|closed（T-β 三态：会话中心分栏浏览）；
   *  q 可选关键字检索（T-81）：主题 ∪ 消息正文 LIKE（服务端），命中行携 match 片段 */
  async listChatSessions(projectId?: number, status?: 'active' | 'converted' | 'closed', q?: string): Promise<ChatSessionListItem[]> {
    const query = new URLSearchParams();
    if (projectId !== undefined) query.set('project_id', String(projectId));
    if (status !== undefined) query.set('status', status);
    if (q !== undefined && q.trim() !== '') query.set('q', q.trim());
    const qs = query.toString();
    const res = await this.request<{ sessions: ChatSessionListItem[] }>('GET', `/api/chat/sessions${qs ? `?${qs}` : ''}`);
    return res.sessions;
  }

  /** 打开会话上报已读（T-115 未读角标）：游标推进到会话当前最大消息 id，列表 unread_count 清零 */
  async markChatSessionRead(id: number): Promise<void> {
    await this.request<void>('POST', `/api/chat/sessions/${id}/read`);
  }

  /** 创建聊天会话（绑定项目；活跃会话上限 429 chat_session_cap）。
   *  followupOf 可选（T-编号）：接续任务场景——Hub 归属+同项目校验（违者 404 source_not_found），
   *  首轮 prompt 烘入源任务上下文（编号/标题/描述/结果摘要/状态） */
  async createChatSession(projectId: number, followupOf?: string): Promise<ChatSession> {
    const res = await this.request<{ session: ChatSession }>('POST', '/api/chat/sessions', {
      project_id: projectId,
      ...(followupOf ? { followup_of: followupOf } : {}),
    });
    return res.session;
  }

  /** 建会话并携首条消息原子完成（T-α 草稿态：面板先开、首条消息才建会话）：
   *  Hub 单事务落会话+首条 pending 消息+派发 chat_assign，任一步校验失败不落库（零孤儿）；
   *  无在线 Agent → 409 no_agent_online；纯图消息合法（content 空 + 带图） */
  async createChatSessionWithMessage(
    projectId: number,
    content: string,
    opts: { followupOf?: string; imageIds?: number[]; agentId?: number } = {},
  ): Promise<{ session: ChatSession; message: ChatMessage }> {
    const res = await this.request<{ session: ChatSession; message: ChatMessage }>('POST', '/api/chat/sessions', {
      project_id: projectId,
      ...(opts.followupOf ? { followup_of: opts.followupOf } : {}),
      // 指定派发 Agent（T-135）：须本项目在线 Agent（hub 归属校验违者 404）；离线回退任一在线并更新绑定
      ...(opts.agentId !== undefined ? { agent_id: opts.agentId } : {}),
      first_message: {
        content,
        ...(opts.imageIds && opts.imageIds.length > 0 ? { image_ids: opts.imageIds } : {}),
      },
    });
    return res;
  }

  /** 会话详情 + 全量消息（面板轮询主读路径） */
  async getChatSession(id: number): Promise<ChatSessionResponse> {
    return this.request<ChatSessionResponse>('GET', `/api/chat/sessions/${id}`);
  }

  /** 发送用户消息（409 no_agent_online/turn_in_progress/session_closed/message_cap；
   *  imageIds 可选 ≤3 张预上传图片 id：404 upload_not_found / 400 image_too_large） */
  async postChatMessage(id: number, content: string, imageIds?: number[]): Promise<ChatMessage> {
    const res = await this.request<{ message: ChatMessage }>('POST', `/api/chat/sessions/${id}/messages`, {
      content,
      ...(imageIds && imageIds.length > 0 ? { image_ids: imageIds } : {}),
    });
    return res.message;
  }

  /** 中断当前回合（T-137）：用户行置 cancelled + hub 下发 chat_cancel 终止 agent 回合；
   *  409 cancel_unsupported（旧 agent 无 chat_cancel cap）/no_pending_turn（重复中断）/no_agent_online。
   *  返回更新后消息行（status=cancelled——chat.event 实时帧同帧冗余合并） */
  async cancelChatTurn(id: number): Promise<ChatMessage> {
    const res = await this.request<{ message: ChatMessage }>('POST', `/api/chat/sessions/${id}/cancel`, {});
    return res.message;
  }

  /** 编辑重发（T-137）：用户消息原址覆盖（edited_at 标记）+ 新内容续起新回合（resume 上下文不丢）；
   *  409 not_editable（在跑回合/非用户消息行）/turn_in_progress/session_closed；
   *  返回更新后消息行（status 重置 pending） */
  async editChatMessage(id: number, messageId: number, content: string): Promise<ChatMessage> {
    const res = await this.request<{ message: ChatMessage }>('POST', `/api/chat/sessions/${id}/messages/${messageId}/edit`, { content });
    return res.message;
  }

  /** 复活会话并携首条消息（T-80 接续复活）：converted 会话发起接续任务时，首条消息发出即
   *  Hub 原子完成 converted → active + 落首条 + 派发 chat_assign；仅 converted 放行
   *  （409 session_not_active）；复活≠绑定——绑定发生在接续任务创建时，放弃建任务无损 */
  async reviveChatSession(id: number, content: string, imageIds?: number[]): Promise<{ session: ChatSession; message: ChatMessage }> {
    return this.request<{ session: ChatSession; message: ChatMessage }>('POST', `/api/chat/sessions/${id}/revive`, {
      content,
      ...(imageIds && imageIds.length > 0 ? { image_ids: imageIds } : {}),
    });
  }

  /** 「从对话生成」：发起总结元回合，返回请求行 id（轮询见 summary 行/请求行 failed 即达终态） */
  async requestChatSummary(id: number): Promise<number> {
    const res = await this.request<{ message_id: number }>('POST', `/api/chat/sessions/${id}/summarize`, {});
    return res.message_id;
  }

  /** 注入/忽略确认（T-δ 判定卡片按钮）：inject=确认注入任务线程（429 inject_cap 频控；
   *  409 invalid_state/task_not_active/inject_unsupported）；ignore=忽略仅留会话。
   *  返回更新后消息行（inject_state 前进：queued/ignored——chat.event 实时收敛同帧冗余） */
  async confirmChatInject(id: number, messageId: number, action: 'inject' | 'ignore'): Promise<ChatMessage> {
    const res = await this.request<{ message: ChatMessage }>('POST', `/api/chat/sessions/${id}/messages/${messageId}/inject`, { action });
    return res.message;
  }

  /** 结束会话（会话页显式弃置；幂等，历史保留只读）。伴随期（绑定非终态任务）Hub 409 chat_session_bound */
  async deleteChatSession(id: number): Promise<void> {
    await this.request<void>('DELETE', `/api/chat/sessions/${id}`);
  }

  /* ---------- artifacts ---------- */

  async listArtifacts(publicId: string): Promise<Artifact[]> {
    const res = await this.request<{ artifacts: Artifact[] }>('GET', `/api/artifacts?task_id=${encodeURIComponent(publicId)}`);
    return res.artifacts;
  }

  /** 认证下载（img/a 标签无法带 Authorization 头 → 前端取 blob 再 objectURL） */
  async fetchArtifact(id: number): Promise<Blob> {
    const headers: Record<string, string> = {};
    const token = getStoredToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${this.baseUrl}/api/artifacts/${id}`, { headers });
    if (!res.ok) {
      let code = String(res.status);
      try {
        const data = (await res.json()) as { error?: unknown };
        if (typeof data?.error === 'string' && data.error) code = data.error;
      } catch {
        /* ignore */
      }
      throw new ApiError(code, res.status, code);
    }
    return res.blob();
  }

  /** 聊天图片下载（同 fetchArtifact 认证模式；404=已转存删除/非属主 → 调用方占位回落） */
  async fetchUpload(id: number): Promise<Blob> {
    const headers: Record<string, string> = {};
    const token = getStoredToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${this.baseUrl}/api/uploads/${id}`, { headers });
    if (!res.ok) {
      let code = String(res.status);
      try {
        const data = (await res.json()) as { error?: unknown };
        if (typeof data?.error === 'string' && data.error) code = data.error;
      } catch {
        /* ignore */
      }
      throw new ApiError(code, res.status, code);
    }
    return res.blob();
  }

  /* ---------- notifications（系统通知中心） ---------- */

  /** 通知列表（新→旧）+ 未读数 */
  async listNotifications(limit = 50): Promise<NotificationListResponse> {
    return this.request<NotificationListResponse>('GET', `/api/notifications?limit=${limit}`);
  }

  /** 单条已读（幂等）；非属主/不存在 → 404 */
  async markNotificationRead(id: number): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('POST', `/api/notifications/${id}/read`, {});
  }

  /** 全部已读；updated=本次置读条数 */
  async markAllNotificationsRead(): Promise<{ ok: boolean; updated: number }> {
    return this.request<{ ok: boolean; updated: number }>('POST', '/api/notifications/read-all', {});
  }

  /* ---------- schedules ---------- */

  async listSchedules(): Promise<Schedule[]> {
    const res = await this.request<{ schedules: Schedule[] }>('GET', '/api/schedules');
    return res.schedules;
  }

  async createSchedule(input: ScheduleInput): Promise<Schedule> {
    const res = await this.request<{ schedule: Schedule }>('POST', '/api/schedules', compact({ ...input }));
    return res.schedule;
  }

  async updateSchedule(id: number, patch: Partial<ScheduleInput> & { enabled?: boolean }): Promise<Schedule> {
    const res = await this.request<{ schedule: Schedule }>('PUT', `/api/schedules/${id}`, patch);
    return res.schedule;
  }

  async deleteSchedule(id: number): Promise<void> {
    await this.request<void>('DELETE', `/api/schedules/${id}`);
  }

  /* ---------- admin ---------- */

  /** 用户列表（仅 admin）：GET /api/users 返回 id/email/name/role/status */
  async listUsers(): Promise<Array<AuthUser & { status: 'pending' | 'active' | 'disabled' }>> {
    const res = await this.request<{ users: Array<AuthUser & { status: 'pending' | 'active' | 'disabled' }> }>('GET', '/api/users');
    return res.users;
  }

  async approveUser(id: number, status: 'active' | 'disabled'): Promise<void> {
    await this.request<void>('POST', `/api/users/${id}/approve`, { status });
  }

  async setUserRole(id: number, role: 'admin' | 'user'): Promise<void> {
    await this.request<void>('POST', `/api/users/${id}/role`, { role });
  }

  async resetUserPassword(id: number, password: string): Promise<void> {
    await this.request<void>('POST', `/api/users/${id}/reset-password`, { password });
  }

  async listAuditLogs(opts: { limit?: number; actor?: number } = {}): Promise<AuditLog[]> {
    const query = new URLSearchParams();
    if (opts.limit !== undefined) query.set('limit', String(opts.limit));
    if (opts.actor !== undefined) query.set('actor', String(opts.actor));
    const qs = query.toString();
    const res = await this.request<{ logs: AuditLog[] }>('GET', `/api/audit-logs${qs ? `?${qs}` : ''}`);
    return res.logs;
  }

  /* ---------- 统计看板（T-110 一期） ---------- */

  /** 统计总览：range=7d/30d/all（缺省服务端 30d）；scope=global（仅管理员）/mine；
   *  projectId=项目下钻（普通用户须属主，否则服务端 404） */
  async getStats(
    opts: { range?: StatsRange; scope?: StatsScope; projectId?: number | null } = {},
  ): Promise<StatsOverview> {
    const query = new URLSearchParams();
    if (opts.range) query.set('range', opts.range);
    if (opts.scope) query.set('scope', opts.scope);
    if (opts.projectId !== undefined && opts.projectId !== null) query.set('project_id', String(opts.projectId));
    const qs = query.toString();
    return this.request<StatsOverview>('GET', `/api/stats/overview${qs ? `?${qs}` : ''}`);
  }

  /* ---------- 工作报告（T-138）：聚合版即时 + AI 叙述版（派发/轮询） ---------- */

  /** 报告筛选（时间窗 UTC 日键双闭；projectId/agentId 缺省=不限；scope 仅管理员生效） */
  private reportQuery(opts: { scope?: StatsScope; from?: string | null; to?: string | null; projectId?: number | null; agentId?: number | null }): URLSearchParams {
    const query = new URLSearchParams();
    if (opts.scope) query.set('scope', opts.scope);
    if (opts.from) query.set('from', opts.from);
    if (opts.to) query.set('to', opts.to);
    if (opts.projectId !== undefined && opts.projectId !== null) query.set('project_id', String(opts.projectId));
    if (opts.agentId !== undefined && opts.agentId !== null) query.set('agent_id', String(opts.agentId));
    return query;
  }

  /** 结构聚合版报告（即时生成，不依赖 agent） */
  async getReport(opts: { scope?: StatsScope; from?: string | null; to?: string | null; projectId?: number | null; agentId?: number | null } = {}): Promise<WorkReport> {
    const qs = this.reportQuery(opts).toString();
    return this.request<WorkReport>('GET', `/api/stats/report${qs ? `?${qs}` : ''}`);
  }

  /** AI 总结状态查询（轮询端点：none/pending/ready/failed） */
  async getReportSummary(
    opts: { scope?: StatsScope; from?: string | null; to?: string | null; projectId?: number | null; agentId?: number | null } = {},
  ): Promise<ReportSummaryResponse> {
    const qs = this.reportQuery(opts).toString();
    return this.request<ReportSummaryResponse>('GET', `/api/stats/report/summary${qs ? `?${qs}` : ''}`);
  }

  /** AI 总结生成（派发经 agent 纯对话链路；force=忽略缓存重新生成。
   *  409 agent_offline / workdir_not_configured → ApiError.code 浮出提示）。
   *  body 键集与 hub ReportSummaryRequestSchema 对齐（snake_case + strict——驼峰键会 400） */
  async requestReportSummary(
    opts: { scope?: StatsScope; from?: string | null; to?: string | null; projectId?: number | null; agentId?: number | null; force?: boolean } = {},
  ): Promise<ReportSummaryResponse> {
    const body: Record<string, unknown> = {};
    if (opts.scope) body.scope = opts.scope;
    if (opts.from) body.from = opts.from;
    if (opts.to) body.to = opts.to;
    if (opts.projectId !== undefined && opts.projectId !== null) body.project_id = opts.projectId;
    if (opts.agentId !== undefined && opts.agentId !== null) body.agent_id = opts.agentId;
    if (opts.force) body.force = true;
    return this.request<ReportSummaryResponse>('POST', '/api/stats/report/summary', body);
  }
}

/** 模块级单例（AuthProvider 缺省 client；组件独立渲染时使用） */
let singleton: ApiClient | null = null;
export function getDefaultClient(): ApiClient {
  singleton ??= new ApiClient();
  return singleton;
}

/** 消息线程渲染用轻量类型再导出（避免页面重复 import） */
export type { Message };