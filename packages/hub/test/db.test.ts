import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  appendTaskEvent,
  createAgent,
  createProject,
  createSchedule,
  createTask,
  createUser,
  getTask,
  insertArtifact,
  insertAuditLog,
  insertMessage,
  insertWechatBinding,
  listAuditLogs,
  listMessages,
  listProjects,
  listTaskEvents,
  listTasks,
  openDatabase,
  updateAgentHeartbeat,
  updateTaskStatus,
  type HubDb,
} from '../src/db/index.js';

let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  hub = openDatabase(':memory:');
  db = hub.db;
});

const mkUser = (email: string, role: 'admin' | 'user' = 'user') =>
  createUser(db, { email, password_hash: 'h', name: 'n', role, status: role === 'admin' ? 'active' : 'pending' });

describe('migration（architecture §3 全表）', () => {
  it('十张表与关键索引齐备', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => (r as { name: string }).name);
    for (const t of [
      'agents',
      'artifacts',
      'audit_logs',
      'messages',
      'projects',
      'schedules',
      'task_events',
      'tasks',
      'users',
      'wechat_bindings',
    ]) {
      expect(tables, t).toContain(t);
    }
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => (r as { name: string }).name);
    for (const i of ['idx_tasks_user_status', 'idx_events_task_seq', 'idx_messages_task_id', 'idx_agents_user']) {
      expect(indexes, i).toContain(i);
    }
  });

  it('WAL 与外键 pragma 生效（文件库；:memory: 不支持 WAL）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-db-'));
    const fileDb = openDatabase(join(dir, 'hub.sqlite'));
    try {
      expect((fileDb.db.pragma('journal_mode', { simple: true }) as string)).toBe('wal');
    } finally {
      fileDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
    expect((db.pragma('foreign_keys', { simple: true }) as number)).toBe(1);
  });
});

describe('users / agents / projects repository', () => {
  it('createUser 落库 pending；email 唯一约束', () => {
    const u = mkUser('a@b.co');
    expect(u.id).toBeGreaterThan(0);
    expect(u.status).toBe('pending');
    expect(() => mkUser('a@b.co')).toThrow();
  });

  it('createAgent 存 token_hash/allowed_workdirs/max_concurrency；按 hash 取回', () => {
    const u = mkUser('a@b.co');
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'main' });
    const a = createAgent(db, {
      user_id: u.id,
      project_id: p.id,
      name: 'agent-1',
      token_hash: 'hash1',
      key_mask: 'tr_***',
      allowed_workdirs: ['/w'],
      max_concurrency: 2,
    });
    expect(a.status).toBe('offline');
    const got = db.prepare('SELECT * FROM agents WHERE token_hash = ?').get('hash1') as Record<string, unknown>;
    expect(got.name).toBe('agent-1');
    expect(JSON.parse(got.allowed_workdirs as string)).toEqual(['/w']);
    expect(got.max_concurrency).toBe(2);
  });

  it('updateAgentHeartbeat 刷新 status/last_seen 与 hello 上报字段', () => {
    const u = mkUser('a@b.co');
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'main' });
    const a = createAgent(db, { user_id: u.id, project_id: p.id, name: 'a', token_hash: 'h', key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    updateAgentHeartbeat(db, a.id, { status: 'online', last_seen_at: '2026-12-19T00:00:00Z', allowed_workdirs: ['/w2'], max_concurrency: 3 });
    const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(a.id) as Record<string, unknown>;
    expect(row.status).toBe('online');
    expect(JSON.parse(row.allowed_workdirs as string)).toEqual(['/w2']);
    expect(row.max_concurrency).toBe(3);
  });

  it('listProjects 按 user 隔离', () => {
    const u1 = mkUser('u1@b.co');
    const u2 = mkUser('u2@b.co');
    createProject(db, { user_id: u1.id, name: 'p1', repo_path: '/a', base_branch: 'm' });
    createProject(db, { user_id: u2.id, name: 'p2', repo_path: '/b', base_branch: 'm' });
    expect(listProjects(db, u1.id).map((p) => p.name)).toEqual(['p1']);
  });
});

describe('tasks repository（双参签名 + public_id + 状态更新）', () => {
  it('createTask 分配 public_id（T-数字）并落 pending', () => {
    const u = mkUser('a@b.co');
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
    const t = createTask(db, { user_id: u.id, project_id: p.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    expect(t.public_id).toMatch(/^T-[0-9]+$/);
    expect(t.status).toBe('pending');
  });

  it('getTask/updateTaskStatus 双参签名：跨用户取回 null、更新 0 行', () => {
    const u1 = mkUser('u1@b.co');
    const u2 = mkUser('u2@b.co');
    const p = createProject(db, { user_id: u1.id, name: 'p', repo_path: '/w', base_branch: 'm' });
    const t = createTask(db, { user_id: u1.id, project_id: p.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    expect(getTask(db, t.id, u2.id)).toBeNull();
    expect(getTask(db, t.id, u1.id)?.public_id).toBe(t.public_id);
    const n = updateTaskStatus(db, t.id, u2.id, ['pending'], 'cancelled');
    expect(n).toBe(0);
    const m = updateTaskStatus(db, t.id, u1.id, ['pending'], 'cancelled');
    expect(m).toBe(1);
  });

  it('listTasks 过滤 user/状态且按创建倒序', () => {
    const u = mkUser('a@b.co');
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
    const mk = (title: string) =>
      createTask(db, { user_id: u.id, project_id: p.id, title, description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const t1 = mk('t1');
    const t2 = mk('t2');
    updateTaskStatus(db, t1.id, u.id, ['pending'], 'cancelled');
    const all = listTasks(db, u.id, {});
    expect(all.map((x) => x.title)).toEqual(['t2', 't1']);
    const onlyCancelled = listTasks(db, u.id, { status: 'cancelled' });
    expect(onlyCancelled.map((x) => x.title)).toEqual(['t1']);
    expect(t1.id).toBeLessThan(t2.id);
  });
});

describe('task_events / messages（seq 幂等 + after 游标）', () => {
  it('appendTaskEvent (task_id,seq) 唯一去重；listTaskEvents after 有序', () => {
    const u = mkUser('a@b.co');
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
    const t = createTask(db, { user_id: u.id, project_id: p.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    appendTaskEvent(db, t.id, 0, 'text', { text: 'a' });
    appendTaskEvent(db, t.id, 1, 'gap', { dropped: 5 });
    appendTaskEvent(db, t.id, 2, 'status', { phase: 'x' });
    expect(() => appendTaskEvent(db, t.id, 1, 'text', { text: 'dup' })).toThrow();
    const after0 = listTaskEvents(db, t.id, 0);
    expect(after0.map((e) => e.seq)).toEqual([1, 2]);
    const all = listTaskEvents(db, t.id, -1);
    expect(all.map((e) => e.type)).toEqual(['text', 'gap', 'status']);
  });

  it('insertMessage + listMessages after 游标与上限', () => {
    const u = mkUser('a@b.co');
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
    const t = createTask(db, { user_id: u.id, project_id: p.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    for (let i = 0; i < 5; i++) {
      insertMessage(db, { task_id: t.id, author_type: 'user', author_id: u.id, kind: 'comment', content: `m${i}`, options: null, meta: null });
    }
    const page1 = listMessages(db, t.id, -1, 2);
    expect(page1.messages.map((m) => m.content)).toEqual(['m0', 'm1']);
    expect(page1.last_id).toBe(2); // 游标 = 本页最后一条 id
    const page2 = listMessages(db, t.id, page1.last_id ?? 0, 2);
    expect(page2.messages.map((m) => m.content)).toEqual(['m2', 'm3']);
    expect(page2.last_id).toBe(4);
  });
});

describe('artifacts（(task_id,sha256) 唯一去重）', () => {
  it('重复 sha256 插入被唯一约束拒绝', () => {
    const u = mkUser('a@b.co');
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
    const t = createTask(db, { user_id: u.id, project_id: p.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const row = { task_id: t.id, user_id: u.id, filename: 'a.png', title: 's', kind: 'screenshot', mime_type: 'image/png', size: 10, storage_path: 'x/y/z.png', sha256: 'a'.repeat(64) };
    insertArtifact(db, row);
    expect(() => insertArtifact(db, row)).toThrow();
    const row2 = { ...row, sha256: 'b'.repeat(64) };
    expect(() => insertArtifact(db, row2)).not.toThrow();
  });
});

describe('schedules / audit_logs / wechat_bindings', () => {
  it('schedule CRUD 与 enabled 切换', () => {
    const u = mkUser('a@b.co');
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
    const s = createSchedule(db, { user_id: u.id, project_id: p.id, agent_id: null, name: 'n', cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt_template: 'p', enabled: 1 });
    expect(s.enabled).toBe(1);
    db.prepare('UPDATE schedules SET enabled = 0 WHERE id = ?').run(s.id);
    expect((db.prepare('SELECT enabled FROM schedules WHERE id = ?').get(s.id) as { enabled: number }).enabled).toBe(0);
  });

  it('audit_logs 插入与按 actor 列表', () => {
    const u = mkUser('a@b.co');
    insertAuditLog(db, { actor_id: u.id, actor_type: 'user', action: 'login', target: null, ip: '1.2.3.4' });
    insertAuditLog(db, { actor_id: u.id, actor_type: 'user', action: 'logout', target: null, ip: '1.2.3.4' });
    const logs = listAuditLogs(db, { actorId: u.id });
    expect(logs.map((l) => l.action)).toEqual(['logout', 'login']); // ts 倒序
  });

  it('wechat_bindings openid 唯一', () => {
    const u = mkUser('a@b.co');
    insertWechatBinding(db, { user_id: u.id, openid: 'ox1' });
    expect(() => insertWechatBinding(db, { user_id: u.id, openid: 'ox1' })).toThrow();
    const u2 = mkUser('c@b.co');
    expect(() => insertWechatBinding(db, { user_id: u2.id, openid: 'ox1' })).toThrow();
  });
});
describe('schema 幂等（重启/既有卷不崩溃）', () => {
  it('同一文件库二次 openDatabase 不抛错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-idem-'));
    const file = join(dir, 'hub.sqlite');
    const h1 = openDatabase(file);
    h1.close();
    const h2 = openDatabase(file);
    expect(() => h2.db.prepare('SELECT COUNT(*) AS n FROM users').get()).not.toThrow();
    h2.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
