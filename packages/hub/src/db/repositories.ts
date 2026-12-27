import type Database from 'better-sqlite3';
import { TASK_LIST_ROW_COLUMNS, type TaskChainNode, type TaskListRow, type TaskStatus } from '@taskrelay/shared';
import {
  type AgentRow,
  type ArtifactRow,
  type AuditLogRow,
  type CreateAgentInput,
  type CreateProjectInput,
  type CreateScheduleInput,
  type CreateTaskInput,
  type InsertArtifactInput,
  type InsertAuditLogInput,
  type InsertMessageInput,
  type MessageRow,
  type InsertNotificationInput,
  type NotificationListItem,
  type NotificationRow,
  type ProjectRow,
  type ScheduleRow,
  type TaskEventRow,
  type TaskRow,
  type UserRow,
} from './types.js';

/**
 * Repository 层：所有按 id 的读取/更新一律 (id, user_id) 双参签名（IDOR 总规则的数据层防线）。
 * 状态迁移的合法性校验不在本层（见 taskService，主表单一事实源 = shared）。
 */

/* ---------- users ---------- */

export function createUser(
  db: Database.Database,
  input: { email: string; password_hash: string; name: string; role: 'admin' | 'user'; status: 'pending' | 'active' | 'disabled' },
): UserRow {
  const info = db
    .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
    .run(input.email, input.password_hash, input.name, input.role, input.status);
  return getUserById(db, Number(info.lastInsertRowid)) as UserRow;
}

export function getUserById(db: Database.Database, id: number): UserRow | null {
  return (db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined) ?? null;
}

export function getUserByEmail(db: Database.Database, email: string): UserRow | null {
  return (db.prepare('SELECT * FROM users WHERE email = ?').get(email) as UserRow | undefined) ?? null;
}

export function bumpTokenVersion(db: Database.Database, userId: number): number {
  db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(userId);
  const row = getUserById(db, userId);
  return row?.token_version ?? 0;
}

export function listUsers(db: Database.Database): UserRow[] {
  return db.prepare('SELECT * FROM users ORDER BY id').all() as UserRow[];
}

/* ---------- projects ---------- */

export function createProject(db: Database.Database, input: CreateProjectInput): ProjectRow {
  const info = db
    .prepare(
      `INSERT INTO projects (user_id, name, repo_path, base_branch, merge_branch, test_command, remotes_json, color, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.user_id,
      input.name,
      input.repo_path ?? '',
      input.base_branch,
      input.merge_branch ?? null,
      input.test_command ?? null,
      input.remotes_json ?? null,
      input.color ?? '#64748B',
      input.description ?? null,
    );
  return getProject(db, Number(info.lastInsertRowid), input.user_id) as ProjectRow;
}

export function getProject(db: Database.Database, id: number, userId: number): ProjectRow | null {
  return (db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(id, userId) as ProjectRow | undefined) ?? null;
}

export function listProjects(db: Database.Database, userId: number): ProjectRow[] {
  return db.prepare('SELECT * FROM projects WHERE user_id = ? ORDER BY id').all(userId) as ProjectRow[];
}

/* ---------- agents ---------- */

export function createAgent(db: Database.Database, input: CreateAgentInput): AgentRow {
  const info = db
    .prepare(
      `INSERT INTO agents (user_id, project_id, name, description, location, token_hash, token_enc, key_mask, allowed_workdirs, max_concurrency)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.user_id,
      input.project_id,
      input.name,
      input.description ?? null,
      input.location ?? null,
      input.token_hash,
      input.token_enc ?? null,
      input.key_mask,
      JSON.stringify(input.allowed_workdirs),
      input.max_concurrency,
    );
  return getAgentById(db, Number(info.lastInsertRowid)) as AgentRow;
}

export function getAgentById(db: Database.Database, id: number): AgentRow | null {
  return (db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow | undefined) ?? null;
}

export function getAgentByTokenHash(db: Database.Database, tokenHash: string): AgentRow | null {
  return (db.prepare('SELECT * FROM agents WHERE token_hash = ?').get(tokenHash) as AgentRow | undefined) ?? null;
}

export function updateAgentHello(
  db: Database.Database,
  id: number,
  u: { allowed_workdirs: string[]; max_concurrency: number; version?: string | null; location?: string | null; caps?: string[] | null },
): void {
  // caps_json 逐次 hello 覆写（能力声明以最近一次 hello 为准；旧 agent 无字段 → NULL=仅手动路径）
  db.prepare(
    `UPDATE agents SET allowed_workdirs = ?, max_concurrency = ?, version = COALESCE(?, version), location = COALESCE(?, location), caps_json = ? WHERE id = ?`,
  ).run(
    JSON.stringify(u.allowed_workdirs),
    u.max_concurrency,
    u.version ?? null,
    u.location ?? null,
    u.caps !== undefined && u.caps !== null ? JSON.stringify(u.caps) : null,
    id,
  );
}

export interface AgentHeartbeatUpdate {
  status: 'online' | 'offline';
  last_seen_at: string;
  allowed_workdirs?: string[];
  max_concurrency?: number;
  version?: string | null;
  location?: string | null;
}

export function updateAgentHeartbeat(db: Database.Database, id: number, u: AgentHeartbeatUpdate): void {
  db.prepare(
    `UPDATE agents SET status = ?, last_seen_at = ?,
       allowed_workdirs = COALESCE(?, allowed_workdirs),
       max_concurrency = COALESCE(?, max_concurrency),
       version = COALESCE(?, version),
       location = COALESCE(?, location)
     WHERE id = ?`,
  ).run(
    u.status,
    u.last_seen_at,
    u.allowed_workdirs ? JSON.stringify(u.allowed_workdirs) : null,
    u.max_concurrency ?? null,
    u.version ?? null,
    u.location ?? null,
    id,
  );
}

export function listAgents(db: Database.Database, userId: number): AgentRow[] {
  return db.prepare('SELECT * FROM agents WHERE user_id = ? ORDER BY id').all(userId) as AgentRow[];
}

/* ---------- tasks ---------- */

export function createTask(db: Database.Database, input: CreateTaskInput): TaskRow {
  // public_id = T-<id>：事务内先取 next id（AUTOINCREMENT 保证一致），避免占位值撞 UNIQUE
  const tx = db.transaction(() => {
    const next = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM tasks').get() as { n: number }).n;
    db.prepare(
      `INSERT INTO tasks (id, user_id, project_id, public_id, title, description, priority, permission_mode,
                          timeout_s, max_budget_usd, auto_commit_push, followup_of, parent_source, chat_session_id, agent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      next,
      input.user_id,
      input.project_id,
      `T-${next}`,
      input.title,
      input.description,
      input.priority,
      input.permission_mode,
      input.timeout_s,
      input.max_budget_usd,
      input.auto_commit_push,
      input.followup_of,
      input.parent_source,
      input.chat_session_id ?? null,
      input.agent_id ?? null,
    );
    return next;
  });
  const id = tx();
  return getTask(db, id, input.user_id) as TaskRow;
}

export function getTask(db: Database.Database, id: number, userId: number): TaskRow | null {
  return (db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(id, userId) as TaskRow | undefined) ?? null;
}

export function getTaskByPublicId(db: Database.Database, publicId: string): TaskRow | null {
  return (db.prepare('SELECT * FROM tasks WHERE public_id = ?').get(publicId) as TaskRow | undefined) ?? null;
}

/** 任务链条节点上限（防御：异常数据/超长谱系不致失控查询） */
const TASK_CHAIN_MAX_NODES = 200;

/**
 * 任务链条：followup_of 谱系全量视图（祖先 → 当前任务 → 后代，后代 BFS 含分支 fan-out）。
 * 返回最小导航节点（shared TaskChainNodeSchema）；followup_of 输出源任务 public 编号
 * （悬空/跨用户引用不可解析 → null = 链头）。parent_source（重派引用）不入链。
 * IDOR 防线：所有查询携带 user_id；环守卫：visited 集合 + 节点上限。
 */
export function getTaskChain(db: Database.Database, task: TaskRow): TaskChainNode[] {
  interface ChainEntry {
    row: TaskRow;
    sourceInternalId: number | null;
  }
  const entries: ChainEntry[] = [];
  const seen = new Set<number>([task.id]);

  // 向上：followup_of 前驱（环/跨用户/缺失即停）
  const ancestors: TaskRow[] = [];
  let cur: TaskRow = task;
  while (cur.followup_of !== null && !seen.has(cur.followup_of) && ancestors.length < TASK_CHAIN_MAX_NODES) {
    const prev = db
      .prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?')
      .get(cur.followup_of, task.user_id) as TaskRow | undefined;
    if (!prev) break;
    ancestors.push(prev);
    seen.add(prev.id);
    cur = prev;
  }
  ancestors.reverse();
  for (const row of ancestors) entries.push({ row, sourceInternalId: row.followup_of });
  entries.push({ row: task, sourceInternalId: task.followup_of });

  // 向下：followup_of 后代（BFS，ORDER BY id 稳定序；环/上限守卫）
  let frontier: number[] = [task.id];
  while (frontier.length > 0 && entries.length < TASK_CHAIN_MAX_NODES) {
    const next: number[] = [];
    for (const parentId of frontier) {
      const kids = db
        .prepare('SELECT * FROM tasks WHERE followup_of = ? AND user_id = ? ORDER BY id')
        .all(parentId, task.user_id) as TaskRow[];
      for (const kid of kids) {
        if (seen.has(kid.id) || entries.length >= TASK_CHAIN_MAX_NODES) continue;
        seen.add(kid.id);
        entries.push({ row: kid, sourceInternalId: kid.followup_of });
        next.push(kid.id);
      }
    }
    frontier = next;
  }

  // 源内部 id → public_id（跨用户/缺失不可解析 → null，前端视为链头）
  const sourceIds = [...new Set(entries.map((e) => e.sourceInternalId).filter((x): x is number => x !== null))];
  const publicById = new Map<number, string>();
  for (const sid of sourceIds) {
    const r = db
      .prepare('SELECT public_id FROM tasks WHERE id = ? AND user_id = ?')
      .get(sid, task.user_id) as { public_id: string } | undefined;
    if (r) publicById.set(sid, r.public_id);
  }

  return entries.map((e) => ({
    public_id: e.row.public_id,
    title: e.row.title,
    status: e.row.status as TaskStatus,
    created_at: e.row.created_at,
    followup_of: e.sourceInternalId === null ? null : (publicById.get(e.sourceInternalId) ?? null),
  }));
}

/** 状态流转记录上限（T-110）：仅保最近 N 条——单任务典型流转 ≤15 次，上限防极端行膨胀；
 *  时间构成聚合对截断不敏感（合成首段以 created_at 起算） */
const STATE_LOG_MAX = 100;

/** 状态更新（带 from 集合乐观校验）；running 记 started_at，终态记 finished_at。返回受影响行数。
 *  T-110 统计看板挂钩（本函数 = 状态机唯一执行点，全部迁移路径经此）：
 *  ① waiting_since——进 waiting_confirm 写时间戳（重入重新计时），离开任意迁移清空
 *     （CASE 中 status 列引用经实测见更新前旧值：SQLite SET 子句按原行求值）；
 *  ② state_log_json——追加 {from,to,at} 轻量流转记录（时间构成聚合数据源）。
 *  注：assignTask 直写 assigned 不经本函数——pending/assigned 同映射 queued 阶段，
 *  聚合侧以合成首段（created_at→首条记录）补偿早段历史，构成时长不失真。 */
export function updateTaskStatus(
  db: Database.Database,
  id: number,
  userId: number,
  fromStatuses: readonly string[],
  toStatus: string,
): number {
  if (fromStatuses.length === 0) return 0;
  const placeholders = fromStatuses.map(() => '?').join(', ');
  const now = new Date().toISOString();
  return db.transaction(() => {
    // 旧状态先读（state_log 的 from 字段；与 UPDATE 同一事务，乐观谓词不变）
    const cur = db
      .prepare(`SELECT status FROM tasks WHERE id = ? AND user_id = ? AND status IN (${placeholders})`)
      .get(id, userId, ...fromStatuses) as { status: string } | undefined;
    if (!cur) return 0;
    const info = db
      .prepare(
        `UPDATE tasks SET status = ?,
         started_at  = CASE WHEN ? = 'running' AND started_at IS NULL THEN ? ELSE started_at END,
         finished_at = CASE WHEN ? IN ('done','failed','cancelled') THEN ? ELSE finished_at END,
         assigned_at = CASE WHEN ? = 'assigned' AND assigned_at IS NULL THEN ? ELSE assigned_at END,
         waiting_since = CASE WHEN ? = 'waiting_confirm' THEN ?
                              WHEN status = 'waiting_confirm' THEN NULL
                              ELSE waiting_since END
       WHERE id = ? AND user_id = ? AND status IN (${placeholders})`,
      )
      .run(
        toStatus,
        toStatus,
        now,
        toStatus,
        now,
        toStatus,
        now,
        toStatus,
        now,
        id,
        userId,
        ...fromStatuses,
      );
    if (info.changes !== 1) return info.changes;
    appendStateLog(db, id, cur.status, toStatus, now);
    return info.changes;
  })();
}

/** 追加状态流转记录（updateTaskStatus 事务内调用）：损坏 JSON 视为空重启——
 *  流转记录是统计补充数据，不得反噬状态机主路径 */
function appendStateLog(db: Database.Database, id: number, from: string, to: string, at: string): void {
  const row = db.prepare('SELECT state_log_json FROM tasks WHERE id = ?').get(id) as
    | { state_log_json: string | null }
    | undefined;
  let log: Array<{ from: string; to: string; at: string }> = [];
  if (row?.state_log_json) {
    try {
      const parsed: unknown = JSON.parse(row.state_log_json);
      if (Array.isArray(parsed)) log = parsed as Array<{ from: string; to: string; at: string }>;
    } catch {
      log = [];
    }
  }
  log.push({ from, to, at });
  db.prepare('UPDATE tasks SET state_log_json = ? WHERE id = ?').run(JSON.stringify(log.slice(-STATE_LOG_MAX)), id);
}

export interface TaskListFilters {
  status?: string;
  projectId?: number;
  agentId?: number;
  archived?: boolean;
  limit?: number;
}

export function listTasks(db: Database.Database, userId: number, filters: TaskListFilters): TaskListRow[] {
  const where: string[] = ['user_id = ?'];
  const params: unknown[] = [userId];
  if (filters.status) {
    where.push('status = ?');
    params.push(filters.status);
  }
  if (filters.projectId !== undefined) {
    where.push('project_id = ?');
    params.push(filters.projectId);
  }
  if (filters.agentId !== undefined) {
    where.push('agent_id = ?');
    params.push(filters.agentId);
  }
  where.push(filters.archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL');
  const limit = filters.limit ?? 200;
  params.push(limit);
  // T-90 列表瘦身：显式轻列选择（列集单一事实源 = shared TaskListRowSchema.shape），
  // 重文本列仅详情接口返回；看板/归档载荷与任务数解耦
  return db
    .prepare(`SELECT ${TASK_LIST_ROW_COLUMNS.join(', ')} FROM tasks WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
    .all(...params) as TaskListRow[];
}

/**  assign 派发/认领写入 agent_id + assigned_at（由 taskService 在主表校验后调用） */
export function assignTask(db: Database.Database, id: number, userId: number, agentId: number): number {
  const now = new Date().toISOString();
  const info = db
    .prepare("UPDATE tasks SET agent_id = ?, assigned_at = ?, status = 'assigned' WHERE id = ? AND user_id = ? AND status = 'pending'")
    .run(agentId, now, id, userId);
  return info.changes;
}

/* ---------- messages ---------- */

export function insertMessage(db: Database.Database, input: InsertMessageInput): MessageRow {
  const info = db
    .prepare('INSERT INTO messages (task_id, author_type, author_id, kind, content, options_json, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(
      input.task_id,
      input.author_type,
      input.author_id,
      input.kind,
      input.content,
      input.options ? JSON.stringify(input.options) : null,
      input.meta ? JSON.stringify(input.meta) : null,
    );
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(info.lastInsertRowid)) as MessageRow;
}

export function listMessages(db: Database.Database, taskId: number, afterId: number, limit: number): { messages: MessageRow[]; last_id: number | null } {
  const capped = Math.min(Math.max(limit, 1), 1000);
  const rows = db
    .prepare('SELECT * FROM messages WHERE task_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
    .all(taskId, afterId, capped) as MessageRow[];
  return { messages: rows, last_id: rows.length > 0 ? (rows[rows.length - 1]?.id ?? null) : null };
}

/* ---------- task_events ---------- */

export function appendTaskEvent(db: Database.Database, taskId: number, seq: number, type: string, payload: Record<string, unknown>): void {
  db.prepare('INSERT INTO task_events (task_id, seq, type, payload) VALUES (?, ?, ?, ?)').run(taskId, seq, type, JSON.stringify(payload));
}

/** B4 保留策略：终态任务 finished_at 早于 cutoff 的事件删除 */
export function pruneTaskEvents(db: Database.Database, cutoffIso: string): number {
  const info = db
    .prepare(
      `DELETE FROM task_events WHERE task_id IN (SELECT id FROM tasks WHERE status IN ('done','failed','cancelled') AND finished_at IS NOT NULL AND finished_at < ?)`,
    )
    .run(cutoffIso);
  return info.changes;
}

export function listTaskEvents(db: Database.Database, taskId: number, afterSeq: number): TaskEventRow[] {
  return db.prepare('SELECT * FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC').all(taskId, afterSeq) as TaskEventRow[];
}

/* ---------- artifacts ---------- */

export function insertArtifact(db: Database.Database, input: InsertArtifactInput): ArtifactRow {
  const info = db
    .prepare(
      'INSERT INTO artifacts (task_id, user_id, filename, title, kind, mime_type, size, storage_path, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      input.task_id,
      input.user_id,
      input.filename,
      input.title,
      input.kind,
      input.mime_type,
      input.size,
      input.storage_path,
      input.sha256,
    );
  return db.prepare('SELECT * FROM artifacts WHERE id = ?').get(Number(info.lastInsertRowid)) as ArtifactRow;
}

export function getArtifact(db: Database.Database, id: number, userId: number): ArtifactRow | null {
  return (db.prepare('SELECT * FROM artifacts WHERE id = ? AND user_id = ?').get(id, userId) as ArtifactRow | undefined) ?? null;
}

export function listArtifacts(db: Database.Database, taskId: number): ArtifactRow[] {
  return db.prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY id').all(taskId) as ArtifactRow[];
}

/* ---------- schedules ---------- */

export function createSchedule(db: Database.Database, input: CreateScheduleInput): ScheduleRow {
  const info = db
    .prepare(
      'INSERT INTO schedules (user_id, project_id, agent_id, name, cron, timezone, prompt_template, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(input.user_id, input.project_id, input.agent_id, input.name, input.cron, input.timezone, input.prompt_template, input.enabled);
  return db.prepare('SELECT * FROM schedules WHERE id = ?').get(Number(info.lastInsertRowid)) as ScheduleRow;
}

export function getSchedule(db: Database.Database, id: number, userId: number): ScheduleRow | null {
  return (db.prepare('SELECT * FROM schedules WHERE id = ? AND user_id = ?').get(id, userId) as ScheduleRow | undefined) ?? null;
}

export function listSchedules(db: Database.Database, userId: number): ScheduleRow[] {
  return db.prepare('SELECT * FROM schedules WHERE user_id = ? ORDER BY id').all(userId) as ScheduleRow[];
}

/* ---------- audit_logs ---------- */

export function insertAuditLog(db: Database.Database, input: InsertAuditLogInput): void {
  db.prepare('INSERT INTO audit_logs (actor_id, actor_type, action, target, ip) VALUES (?, ?, ?, ?, ?)').run(
    input.actor_id,
    input.actor_type,
    input.action,
    input.target,
    input.ip,
  );
}

export function listAuditLogs(db: Database.Database, filters: { actorId?: number; limit?: number }): AuditLogRow[] {
  const where = filters.actorId !== undefined ? 'actor_id = ?' : '1 = 1';
  const params: unknown[] = filters.actorId !== undefined ? [filters.actorId] : [];
  params.push(Math.min(filters.limit ?? 200, 1000));
  return db.prepare(`SELECT * FROM audit_logs WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ?`).all(...params) as AuditLogRow[];
}

/* ---------- wechat_bindings ---------- */

export function insertWechatBinding(db: Database.Database, input: { user_id: number; openid: string }): void {
  db.prepare('INSERT INTO wechat_bindings (user_id, openid) VALUES (?, ?)').run(input.user_id, input.openid);
}

export function getWechatBindingByOpenid(db: Database.Database, openid: string): { user_id: number } | null {
  return (db.prepare('SELECT user_id FROM wechat_bindings WHERE openid = ?').get(openid) as { user_id: number } | undefined) ?? null;
}

/* ---------- notifications（系统通知模块） ---------- */

export function insertNotification(db: Database.Database, input: InsertNotificationInput): NotificationRow {
  const info = db
    .prepare('INSERT INTO notifications (user_id, task_id, type, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(input.user_id, input.task_id, input.type, input.body, new Date().toISOString());
  return db.prepare('SELECT * FROM notifications WHERE id = ?').get(Number(info.lastInsertRowid)) as NotificationRow;
}

/** 列表（新→旧）：LEFT JOIN tasks 取导航字段（public_id/title）；user_id 恒为属主（IDOR 数据层防线） */
export function listNotifications(db: Database.Database, userId: number, limit: number): NotificationListItem[] {
  const capped = Math.min(Math.max(limit, 1), 200);
  return db
    .prepare(
      `SELECT n.id, n.user_id, n.task_id, n.type, n.body, n.read_at, n.created_at,
              t.public_id AS task_public_id, t.title AS task_title
       FROM notifications n LEFT JOIN tasks t ON t.id = n.task_id
       WHERE n.user_id = ? ORDER BY n.id DESC LIMIT ?`,
    )
    .all(userId, capped) as NotificationListItem[];
}

export function countUnreadNotifications(db: Database.Database, userId: number): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId) as { n: number }).n;
}

/** 单条置读（幂等：已读再按仍视为成功）；非属主/不存在 → false（路由层 404） */
export function markNotificationRead(db: Database.Database, userId: number, id: number): boolean {
  const owned = db.prepare('SELECT id FROM notifications WHERE id = ? AND user_id = ?').get(id, userId) as { id: number } | undefined;
  if (!owned) return false;
  db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL').run(new Date().toISOString(), id);
  return true;
}

export function markAllNotificationsRead(db: Database.Database, userId: number): number {
  const info = db
    .prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
    .run(new Date().toISOString(), userId);
  return info.changes;
}

/** 任务事件消解（如问题已答复）：该任务指定类型的未读通知批量置读；返回置读数 */
export function resolveNotificationsForTask(db: Database.Database, taskId: number, types: readonly string[]): number {
  if (types.length === 0) return 0;
  const placeholders = types.map(() => '?').join(', ');
  const info = db
    .prepare(`UPDATE notifications SET read_at = ? WHERE task_id = ? AND type IN (${placeholders}) AND read_at IS NULL`)
    .run(new Date().toISOString(), taskId, ...types);
  return info.changes;
}