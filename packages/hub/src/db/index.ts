import Database from 'better-sqlite3';
import { SCHEMA_SQL } from './schema.js';

export interface HubDb {
  db: Database.Database;
  close(): void;
}

/** 打开/初始化 Hub 数据库（WAL + 外键 + busy_timeout；迁移=全量 DDL，幂等 IF NOT EXISTS 不适用——新库建表、已有库由 migrate 层处理（Phase 1 后续）） */
export function openDatabase(path: string): HubDb {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA_SQL);
  // 轻量列迁移：存量 agents 表补 token_enc（Key 加密落库，见 agent-token-reveal）
  const agentCols = db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
  const agentAdds: Array<[string, string]> = [
    ['token_enc', 'token_enc TEXT'],
    ['workdir', 'workdir TEXT'],
    ['permission_mode', "permission_mode TEXT NOT NULL DEFAULT 'bypass'"],
    ['install_config_enc', 'install_config_enc TEXT'],
    // 升级通道二期（docs/agent-upgrade.md §5/§6）：能力声明 + 推送状态机
    ['caps_json', 'caps_json TEXT'],
    ['upgrade_state', 'upgrade_state TEXT'],
    ['upgrade_state_json', 'upgrade_state_json TEXT'],
    // T-131 Agent 本地仓库路径三列（Web 覆盖 / config 自报 / 弱校验警告；派发三级链取值）
    ['repo_path', 'repo_path TEXT'],
    ['repo_path_self', 'repo_path_self TEXT'],
    ['repo_path_warnings', 'repo_path_warnings TEXT'],
  ];
  for (const [name, ddl] of agentAdds) {
    if (!agentCols.some((c) => c.name === name)) db.prepare(`ALTER TABLE agents ADD COLUMN ${ddl}`).run();
  }
  // 存量 tasks 表列迁移（新库由 SCHEMA_SQL DDL 直含）：
  // chat_session_id=需求沟通聊天（建任务烘入沟通上下文；无 FK 同 schedule_id 先例）；
  // requeue_attempts=assigned 僵尸自动回队计数（bugreport-assigned-zombie-stuck §6.2）；
  // live_diff 三列=执行中实时 diff 快照（T-79 乙，agent task_live_diff 帧最新态；终态清空）；
  // waiting_since/state_log_json=统计看板度量（T-110：待确认停留时间戳 + 状态流转记录）
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  const taskAdds: Array<[string, string]> = [
    ['chat_session_id', 'chat_session_id INTEGER'],
    ['requeue_attempts', 'requeue_attempts INTEGER NOT NULL DEFAULT 0'],
    ['live_diff', 'live_diff TEXT'],
    ['live_diff_truncated', 'live_diff_truncated INTEGER'],
    ['live_diff_at', 'live_diff_at TEXT'],
    ['waiting_since', 'waiting_since TEXT'],
    ['state_log_json', 'state_log_json TEXT'],
  ];
  for (const [name, ddl] of taskAdds) {
    if (!taskCols.some((c) => c.name === name)) db.prepare(`ALTER TABLE tasks ADD COLUMN ${ddl}`).run();
  }
  // 存量 projects 表列迁移（T-114 worktree 隔离并行）：merge_branch=合入分支（NULL → 有效值
  // 取 base_branch）；test_command=项目级测试门命令（合并前执行，红 → 自动调整）
  const projectCols = db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>;
  const projectAdds: Array<[string, string]> = [
    ['merge_branch', 'merge_branch TEXT'],
    ['test_command', 'test_command TEXT'],
    // T-131 项目级远程仓库地址清单（JSON 数组；主地址在前镜像回退序；只存 URL 不存凭据）
    ['remotes_json', 'remotes_json TEXT'],
  ];
  for (const [name, ddl] of projectAdds) {
    if (!projectCols.some((c) => c.name === name)) db.prepare(`ALTER TABLE projects ADD COLUMN ${ddl}`).run();
  }
  // 存量 chat_sessions 表列迁移：source_task_id=接续源任务内部 id（需求沟通聊天接续上下文，
  // 无 FK 同 tasks.chat_session_id 先例；归属+同项目校验在服务层）；
  // last_read_message_id=已读游标（T-115 未读角标：打开会话/发消息推进，列表据此聚合 unread_count）
  const chatCols = db.prepare('PRAGMA table_info(chat_sessions)').all() as Array<{ name: string }>;
  const chatAdds: Array<[string, string]> = [
    ['source_task_id', 'source_task_id INTEGER'],
    ['last_read_message_id', 'last_read_message_id INTEGER'],
    // T-135 绑定派发 Agent：创建指定/离线回退更新绑定；卡片次行「项目 · Agent」展示源
    ['agent_id', 'agent_id INTEGER'],
  ];
  for (const [name, ddl] of chatAdds) {
    if (!chatCols.some((c) => c.name === name)) db.prepare(`ALTER TABLE chat_sessions ADD COLUMN ${ddl}`).run();
  }
  // 存量 chat_messages 表列迁移：attachments_json=聊天图片附件元数据（聊一聊图片收发；
  // uploads 表引用，「从对话生成」建任务时完整转存为任务 screenshot 附件）；
  // milestone=任务进度里程碑（T-γ chat_progress：kind=task_progress 行携带，其余 NULL）
  const chatMsgCols = db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>;
  const chatMsgAdds: Array<[string, string]> = [
    ['attachments_json', 'attachments_json TEXT'],
    ['milestone', 'milestone TEXT'],
    // T-δ 执行中指令注入：用户行注入生命周期 + 判定回合产物
    ['inject_state', 'inject_state TEXT'],
    ['verdict_json', 'verdict_json TEXT'],
    // T-116 待确认提问：question 行选项数组 JSON（其余 NULL）
    ['options_json', 'options_json TEXT'],
    // T-125 对话 token 上报：回合 SDK modelUsage JSON（统计看板对话侧聚合源；历史回合 NULL）
    ['model_usage_json', 'model_usage_json TEXT'],
    // T-127 进度卡编号归属：task_progress 行归属任务编号（历史旧行 NULL 前端回退解析 content）
    ['task_public_id', 'task_public_id TEXT'],
    // T-137 编辑重发标记：用户消息原址覆盖重发时间戳（未编辑/非用户行 NULL）
    ['edited_at', 'edited_at TEXT'],
  ];
  for (const [name, ddl] of chatMsgAdds) {
    if (!chatMsgCols.some((c) => c.name === name)) db.prepare(`ALTER TABLE chat_messages ADD COLUMN ${ddl}`).run();
  }
  return { db, close: () => db.close() };
}

export * from './types.js';
export * from './repositories.js';