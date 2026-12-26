/**
 * 查询缓存键单点定义（T-117）：接口 + 参数 → 稳定字符串键。
 * 同键 = 同数据语义（如 'projects'/'agents' 被看板/详情/管理页共享——同一接口同参，
 * 任一处刷新即全体受益）；按实体粒度的键带 id（任务详情/事件流/聊天会话）。
 * 注意：会话中心「搜索词」不进键——搜索结果瞬态不缓存，只缓存无检索词的全量列表。
 */
export const cacheKeys = {
  /** GET /api/projects（侧栏过滤区/看板/详情/管理页共享） */
  projects: 'projects',
  /** GET /api/agents（看板/详情/Agents/调度页共享） */
  agents: 'agents',
  /** GET /api/tasks（看板在板列表） */
  boardTasks: 'tasks:board',
  /** GET /api/tasks?archived=true（归档区列表） */
  archivedTasks: 'tasks:archived',
  /** GET /api/tasks/:publicId（任务详情，含消息/产物/链） */
  taskDetail: (publicId: string): string => `tasks:detail:${publicId}`,
  /** GET /api/tasks/:publicId/events（任务事件流初始全量） */
  taskEvents: (publicId: string): string => `tasks:events:${publicId}`,
  /** GET /api/chat/sessions（无检索词全量列表；搜索结果为瞬态不缓存） */
  chatSessions: 'chat:sessions',
  /** GET /api/chat/sessions/:id（会话行 + 全量消息，面板/会话中心共享） */
  chatSession: (id: number): string => `chat:session:${id}`,
  /** GET /api/stats/overview（范围/口径/项目下钻组合键） */
  stats: (range: string, scope: string, projectId: number | null): string =>
    `stats:${range}:${scope}:${projectId ?? 'all'}`,
  /** GET /api/schedules（调度页列表） */
  schedules: 'schedules',
  /** GET /api/users（管理页用户列表） */
  adminUsers: 'admin:users',
  /** GET /api/audit-logs（管理页审计日志） */
  adminLogs: 'admin:logs',
} as const;