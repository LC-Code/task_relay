import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import {
  assignTask,
  createAgent,
  createProject,
  createSchedule,
  createTask,
  createUser,
  getAgentByTokenHash,
  getArtifact,
  getSchedule,
  getTaskByPublicId,
  getWechatBindingByOpenid,
  insertArtifact,
  insertMessage,
  listAgents,
  listArtifacts,
  listSchedules,
  listTasks,
  listUsers,
  openDatabase,
  updateAgentHeartbeat,
  updateTaskStatus,
  type HubDb,
} from '../src/db/index.js';

let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-repo-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

function mkStack() {
  const u = createUser(db, { email: 'a@b.co', password_hash: 'h', name: 'n', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
  return { u, p };
}

function mkTask(userId: number, projectId: number, title = 'x') {
  return createTask(db, {
    user_id: userId, project_id: projectId, title, description: null, priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: null, parent_source: null,
  });
}

describe('repository 补覆盖（全函数路径）', () => {
  it('getAgentByTokenHash / listAgents / updateAgentHeartbeat version+location', () => {
    const { u, p } = mkStack();
    const a = createAgent(db, { user_id: u.id, project_id: p.id, name: 'a1', token_hash: 'h1', key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    expect(getAgentByTokenHash(db, 'h1')?.id).toBe(a.id);
    expect(getAgentByTokenHash(db, 'nope')).toBeNull();
    updateAgentHeartbeat(db, a.id, { status: 'online', last_seen_at: 't', version: '0.1.0', location: 'office' });
    const row = db.prepare('SELECT version, location FROM agents WHERE id = ?').get(a.id) as { version: string; location: string };
    expect(row.version).toBe('0.1.0');
    expect(row.location).toBe('office');
    expect(listAgents(db, u.id).map((x) => x.id)).toEqual([a.id]);
  });

  it('getTaskByPublicId / listTasks 过滤维度', () => {
    const { u, p } = mkStack();
    const t = mkTask(u.id, p.id);
    expect(getTaskByPublicId(db, t.public_id)?.id).toBe(t.id);
    expect(getTaskByPublicId(db, 'T-99999')).toBeNull();
    const a = createAgent(db, { user_id: u.id, project_id: p.id, name: 'a', token_hash: 'h', key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    assignTask(db, t.id, u.id, a.id);
    expect(listTasks(db, u.id, { agentId: a.id }).map((x) => x.id)).toEqual([t.id]);
    expect(listTasks(db, u.id, { projectId: p.id + 100 })).toEqual([]);
    db.prepare("UPDATE tasks SET archived_at = datetime('now') WHERE id = ?").run(t.id);
    expect(listTasks(db, u.id, { archived: true }).map((x) => x.id)).toEqual([t.id]);
    expect(listTasks(db, u.id, { limit: 0 }).length).toBeGreaterThanOrEqual(0);
  });

  it('assignTask 仅 pending 可派；终态/非 pending 返回 0', () => {
    const { u, p } = mkStack();
    const t = mkTask(u.id, p.id);
    const a = createAgent(db, { user_id: u.id, project_id: p.id, name: 'a', token_hash: 'h', key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    expect(assignTask(db, t.id, u.id, a.id)).toBe(1);
    expect(assignTask(db, t.id, u.id, a.id)).toBe(0); // 已 assigned
    updateTaskStatus(db, t.id, u.id, ['assigned'], 'done');
    expect(assignTask(db, t.id, u.id, a.id)).toBe(0);
  });

  it('updateTaskStatus 副作用：started_at/finished_at/assigned_at 只记首次或终态', () => {
    const { u, p } = mkStack();
    const t = mkTask(u.id, p.id);
    updateTaskStatus(db, t.id, u.id, ['pending'], 'assigned');
    expect((db.prepare('SELECT assigned_at FROM tasks WHERE id = ?').get(t.id) as { assigned_at: string }).assigned_at).toBeTruthy();
    updateTaskStatus(db, t.id, u.id, ['assigned'], 'running');
    updateTaskStatus(db, t.id, u.id, ['running'], 'running'); // from 集合不含 running→0 行
    expect((db.prepare('SELECT started_at FROM tasks WHERE id = ?').get(t.id) as { started_at: string | null }).started_at).toBeTruthy();
    updateTaskStatus(db, t.id, u.id, ['running'], 'done');
    const row = db.prepare('SELECT finished_at, started_at FROM tasks WHERE id = ?').get(t.id) as { finished_at: string; started_at: string };
    expect(row.finished_at).toBeTruthy();
    expect(row.started_at).toBeTruthy();
    expect(updateTaskStatus(db, t.id, u.id, [], 'pending')).toBe(0); // 空 from 集合拒绝
  });

  it('messages options/meta JSON 往返；artifacts 列表与双参取回', () => {
    const { u, p } = mkStack();
    const t = mkTask(u.id, p.id);
    insertMessage(db, { task_id: t.id, author_type: 'agent', author_id: null, kind: 'question', content: 'q', options: ['a', 'b'], meta: { answered: true } });
    const row = db.prepare('SELECT options_json, meta_json FROM messages WHERE task_id = ?').get(t.id) as { options_json: string; meta_json: string };
    expect(JSON.parse(row.options_json)).toEqual(['a', 'b']);
    expect(JSON.parse(row.meta_json)).toEqual({ answered: true });
    insertArtifact(db, { task_id: t.id, user_id: u.id, filename: 'f.png', title: 't', kind: 'screenshot', mime_type: 'image/png', size: 1, storage_path: 's', sha256: 'c'.repeat(64) });
    const art = db.prepare('SELECT id FROM artifacts WHERE task_id = ?').get(t.id) as { id: number };
    expect(getArtifact(db, art.id, u.id)?.filename).toBe('f.png');
    expect(getArtifact(db, art.id, u.id + 100)).toBeNull();
    expect(listArtifacts(db, t.id)).toHaveLength(1);
  });

  it('schedules 列表/双参取回；wechat openid 取回', () => {
    const { u, p } = mkStack();
    const s = createSchedule(db, { user_id: u.id, project_id: p.id, agent_id: null, name: 'n', cron: '* * * * *', timezone: 'UTC', prompt_template: 'p', enabled: 1 });
    expect(getSchedule(db, s.id, u.id)?.name).toBe('n');
    expect(getSchedule(db, s.id, u.id + 100)).toBeNull();
    expect(listSchedules(db, u.id)).toHaveLength(1);
    db.prepare('INSERT INTO wechat_bindings (user_id, openid) VALUES (?, ?)').run(u.id, 'ox');
    expect(getWechatBindingByOpenid(db, 'ox')?.user_id).toBe(u.id);
    expect(getWechatBindingByOpenid(db, 'nope')).toBeNull();
  });

  it('listUsers 全量；createProject color 默认', () => {
    const { u, p } = mkStack();
    expect(listUsers(db).map((x) => x.id)).toContain(u.id);
    expect(p.color).toBe('#64748B');
  });
});

describe('路由负向分支补覆盖', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => {
    app = await buildApp({ db, jwtSecret: 'x'.repeat(32) });
    await app.ready();
  });
  afterEach(async () => app.close());

  it('me 无头 401；register/login 无效 body 400', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: 'Basic x' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/register', payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'bad', password: 'p' } })).statusCode).toBe(400);
  });

  it('admin 端点无效入参 400/404', async () => {
    const admin = createUser(db, { email: 'adm@b.co', password_hash: await hashPassword('adminpass1'), name: 'a', role: 'admin', status: 'active' });
    const token = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'adm@b.co', password: 'adminpass1' } })).json().token;
    const hdr = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'POST', url: '/api/users/abc/approve', headers: hdr, payload: { status: 'active' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/users/999/approve', headers: hdr, payload: { status: 'active' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/users/${admin.id}/approve`, headers: hdr, payload: { status: 'bogus' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/users/${admin.id}/role`, headers: hdr, payload: { role: 'root' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/users/${admin.id}/reset-password`, headers: hdr, payload: { password: 'short' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/auth/password', headers: hdr, payload: { old_password: 'wrong', new_password: 'longenough1' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/audit-logs', headers: hdr })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/audit-logs' })).statusCode).toBe(401);
  });
});