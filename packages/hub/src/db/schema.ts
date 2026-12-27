/** 数据模型 DDL（architecture §3 v2.2）。索引服务于：用户隔离查询、事件 seq 幂等、消息游标、产物去重。 */

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'pending',
  token_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  -- T-131 远程仓库清单时代：repo_path 降为可选回退缺省（'' = 未配置；派发三级链
  -- agent 本地路径 ?? repo_path ?? 报错的末位）。语义=「Agent 未自报本地路径时的缺省工作目录」。
  -- 存量库列保留 NOT NULL（服务层写 '' 表未配置），新库 DDL 直含 DEFAULT ''
  repo_path TEXT NOT NULL DEFAULT '',
  base_branch TEXT NOT NULL,
  -- T-131 项目级远程仓库地址清单（JSON 数组字符串：有序，首=主地址，其余=镜像/多协议回退序；
  -- 只存 URL 不存凭据——凭据靠各机本地 git 环境 SSH key/credential helper；NULL/损坏=未登记）。
  -- 存量库经 PRAGMA 列迁移补列（db/index.ts）
  remotes_json TEXT,
  -- T-114 单 Agent 多任务并行（worktree 隔离）：merge_branch=合入分支（缺省 NULL → 有效值取
  -- base_branch，即合回主分支=现状语义）；worktree 切点=origin/<有效值>（切点=落点单主干），
  -- Agent 合并队列 ff 推送落点同此。test_command=项目级测试门命令（合并前 worktree 内执行，
  -- 红 → 原 Agent 会话内自动调整 ≤K 次）。存量库经 PRAGMA 列迁移补列（db/index.ts）
  merge_branch TEXT,
  test_command TEXT,
  color TEXT NOT NULL DEFAULT '#64748B',
  description TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);

CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  description TEXT,
  location TEXT,
  executor_type TEXT NOT NULL DEFAULT 'claude',
  token_hash TEXT NOT NULL UNIQUE,
  token_enc TEXT,
  key_mask TEXT NOT NULL,
  allowed_workdirs TEXT NOT NULL DEFAULT '[]',
  -- T-131 Agent 本地仓库路径双列（机器本地事实，机器×项目注册各自维护）：
  -- repo_path = Web 端手动覆盖值（优先；NULL = 无覆盖）；repo_path_self = agent config 自报值
  -- （经 POST /api/agent/repo-path REST 通道上报；WS 帧键集被 tp 审计钉死不动）；
  -- 派发取值链 repo_path ?? repo_path_self ?? project.repo_path（皆缺派发报错）。
  -- repo_path_warnings = 最近一次自报的弱校验警告 JSON 数组（不匹配仅警告不阻断；Web 展示）。
  -- 存量库经 PRAGMA 列迁移补列（db/index.ts）
  repo_path TEXT,
  repo_path_self TEXT,
  repo_path_warnings TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'offline',
  last_seen_at TEXT,
  version TEXT,
  -- 升级通道（docs/agent-upgrade.md §5/§6）：caps_json=hello 能力声明（JSON 数组，如 ["upgrade"]；
  -- 旧 agent NULL=仅手动路径）；upgrade_state=推送状态机（NULL/AGENT_UPGRADE_STATES：pushed/accepted/
  -- draining/done/failed）；upgrade_state_json=状态详情（deferred 清单 {running,chat} / 失败 {stage,error} /
  -- done {version}）。存量库经 PRAGMA 列迁移补列（db/index.ts）。
  caps_json TEXT,
  upgrade_state TEXT,
  upgrade_state_json TEXT,
  done_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agents_user ON agents(user_id);

-- 需求沟通聊天（创建任务前与 Agent 澄清需求）：会话绑定项目与属主；session_id=最近一轮 CLI 会话（resume 接续）；
-- summary_json=「从对话生成」最新成功产物 {"title","description"}。任务创建即关闭（closed，历史只读）。
-- 项目删除级联清理聊天数据（tasks.chat_session_id 无 FK——同 schedule_id 先例，聊天删除不违任务外键）
CREATE TABLE IF NOT EXISTS chat_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  summary_json TEXT,
  -- 接续源任务内部 id（无 FK 同 tasks.chat_session_id 先例：源任务归档/删除不违会话外键；
  -- 归属+同项目校验在服务层；首轮 prompt 烘入【源任务上下文】；存量库经 PRAGMA 列迁移补列）
  source_task_id INTEGER,
  -- 会话内已读游标（T-115 未读角标）：已读到的最大 chat_messages.id（NULL=从未读过）；
  -- 打开会话 POST :id/read 推进到当前 MAX(id)，用户发消息时顺带推进（只前进不后退）；
  -- 未读数 = 之后 role=agent 且 kind=message 的行数；存量库经 PRAGMA 列迁移补列
  last_read_message_id INTEGER,
  -- 绑定派发 Agent（T-135）：创建时可指定（须本项目，归属校验服务层）；缺省/存量 NULL；
  -- 派发优先绑定 Agent——其离线时回退任一在线 Agent 并在回合事务内更新本列；存量库经 PRAGMA 列迁移补列
  agent_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id, status);

-- 聊天消息：role=user/agent/system；kind=message（常规对话）/summarize_request（总结请求元回合）/summary（总结结果元回合）/
-- task_progress（T-γ 任务进度：任务线程向伴随会话回传的里程碑/收尾消息，纯下行不占回合）；
-- status 跟踪 Agent 回合：pending 等待回复 → replied/failed（error 存原因）；懒过期由服务层按 created_at 判定；
-- attachments_json=用户随消息上传的图片元数据数组 [{id,filename,mime_type,size}]（uploads 表引用；
-- 「从对话生成」建任务时转写为任务 screenshot 附件——完整转存；存量库经 PRAGMA 列迁移补列）
-- milestone=任务进度里程碑（CHAT_MILESTONES：started/complete/failed/cancelled；仅 kind=task_progress 行，
-- 其余 NULL；存量库经 PRAGMA 列迁移补列）
-- inject_state=执行中指令注入生命周期（T-δ CHAT_INJECT_STATES：judging/confirm/queued/injected/dropped/
-- ignored；仅伴随会话绑定非终态任务期间的用户行携带，其余 NULL）；verdict_json=判定回合产物
-- {"verdict","reason","suggestion?"}（inject_state>=confirm 行携带）；存量库经 PRAGMA 列迁移补列
-- options_json=提问选项数组 JSON（T-116：仅 kind=question 行携带 ["甲","乙"]，无选项/其余 NULL；
-- 与任务侧 messages.options_json 同列名同语义；存量库经 PRAGMA 列迁移补列）
-- model_usage_json=回合 SDK modelUsage（T-125 对话 token 上报：chat_reply.model_usage 落库，
-- 与任务侧 tasks.model_usage_json 同形——stats-service 按项目聚合对话 token 全景；
-- 历史回合/失败回合 NULL 留空不造数；存量库经 PRAGMA 列迁移补列）
-- task_public_id=进度行归属任务编号（T-127：仅 kind=task_progress 行携带——hub 固定事件持
-- 任务引用、agent 上报 chat_progress 帧本携 task_id，两通道落库写入；进度卡按行渲染链接；
-- 历史旧行 NULL → 前端回退解析 content 前缀；存量库经 PRAGMA 列迁移补列）
-- edited_at=编辑重发时间戳（T-137：用户消息原址覆盖重发后落 datetime('now')——前端「已编辑」
-- 标记；未编辑/agent/system 行 NULL；存量库经 PRAGMA 列迁移补列）
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_session_id INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'message',
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'replied',
  error TEXT,
  attachments_json TEXT,
  milestone TEXT,
  inject_state TEXT,
  verdict_json TEXT,
  options_json TEXT,
  model_usage_json TEXT,
  task_public_id TEXT,
  edited_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(chat_session_id, id);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  agent_id INTEGER REFERENCES agents(id),
  schedule_id INTEGER,
  followup_of INTEGER REFERENCES tasks(id),
  parent_source INTEGER REFERENCES tasks(id),
  -- 需求沟通聊天会话 id（无 FK 同 schedule_id 先例：聊天数据可随项目级联清理而不违任务外键；
  -- 归属校验在服务层；创建时烘入沟通记录为起始上下文；存量库经 PRAGMA 列迁移补列）
  chat_session_id INTEGER,
  kind TEXT NOT NULL DEFAULT 'task',
  title TEXT NOT NULL,
  description TEXT,
  priority TEXT NOT NULL DEFAULT 'medium',
  status TEXT NOT NULL DEFAULT 'pending',
  permission_mode TEXT,
  timeout_s INTEGER,
  max_budget_usd REAL,
  auto_commit_push INTEGER NOT NULL DEFAULT 1,
  session_id TEXT,
  result_summary TEXT,
  error TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  cost_usd REAL,
  num_turns INTEGER,
  model_usage_json TEXT,
  diff_snapshot TEXT,
  commits_json TEXT,
  -- 执行中实时 diff 快照（T-79 乙）：agent 周期上行 task_live_diff 帧的最新态（覆盖式更新，
  -- 非事件流水）；web 经 WS task.live_diff 帧实时下行、REST 任务行取快照兜底（重连校准同源）；
  -- 终态（complete/fail/cancel）清空——完整变更以 diff_snapshot 为准。存量库经 PRAGMA 列迁移补列
  live_diff TEXT,
  live_diff_truncated INTEGER,
  live_diff_at TEXT,
  -- 待确认停留度量（T-110 统计看板）：进入 waiting_confirm 写时间戳、离开（answer/complete/
  -- cancel 等任意迁移）清空；重入重新计时。存量库经 PRAGMA 列迁移补列（db/index.ts）
  waiting_since TEXT,
  -- 状态流转记录（T-110 时间构成聚合）：updateTaskStatus 单一执行点追加 {from,to,at} 轻量
  -- 流转数组（JSON，上限截断保近期）；存量任务 NULL → 聚合侧用 created/started/finished 近似
  state_log_json TEXT,
  archived_at TEXT,
  starred_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  assigned_at TEXT,
  -- assigned 僵尸处置计数（bugreport-assigned-zombie-stuck §6.2）：自动回队重派次数，
  -- 达上限（ZOMBIE_REQUEUE_MAX）不再自动重派 → failed 浮出人工（防无限循环）。
  -- 存量库经 PRAGMA 列迁移补列（db/index.ts）
  requeue_attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_user_status ON tasks(user_id, status);
-- Hub 级执行记录查询（execution-history：项目终态任务按完成时间聚合）
CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  author_type TEXT NOT NULL,
  author_id INTEGER,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  options_json TEXT,
  meta_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_task_id ON messages(task_id, id);

CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(task_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON task_events(task_id, seq);

CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  filename TEXT NOT NULL,
  title TEXT,
  kind TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(task_id, sha256)
);

-- 任务创建前的预上传图片（POST /api/uploads）：内容寻址去重（user_id,sha256）；
-- 建任务时经 image_ids 校验归属后转写为 artifacts 行（storage_path 复用）并删除本表行
CREATE TABLE IF NOT EXISTS uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_uploads_user ON uploads(user_id);

CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  agent_id INTEGER REFERENCES agents(id),
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  prompt_template TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS wechat_bindings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  openid TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 系统通知（通知中心模块）：任务关键状态事件（done/failed/waiting_confirm）→ 属主通知；
-- read_at NULL = 未读；task_id 可空（通知与任务解耦演进）；列表经 LEFT JOIN tasks 取导航字段
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  task_id INTEGER REFERENCES tasks(id),
  type TEXT NOT NULL,
  body TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, id);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  actor_type TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  ip TEXT,
  ts TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_logs(actor_id, ts);

-- 工作报告 AI 总结（T-138）：缓存 + 回合状态表。scope_key = 筛选范围指纹
-- （user 内唯一裁定缓存命中；范围变化 = 新键可重新生成，旧缓存自然留存）。
-- 回合经 agent 纯对话链路（chat-runner，不动 git）：chat_assign.chat_id = REPORT_CHAT_ID_BASE + id、
-- message_id = id（与 chat_sessions 自增空间隔离，gateway 据此分流回传；agent 端零改动）。
-- pending 回合读取/新发时懒过期（CHAT_EXPIRE_S）置 failed{timeout}；同键 pending 不重复派发。
CREATE TABLE IF NOT EXISTS report_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  scope_key TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'mine',
  from_day TEXT,
  to_day TEXT,
  project_id INTEGER,
  agent_id INTEGER,
  -- 实际派发叙述的 Agent（回传归属校验：回传 agent 须等于本列且属主 = user_id，防跨 agent 串话）
  dispatch_agent_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_report_summaries_user ON report_summaries(user_id, scope_key, id);
`;