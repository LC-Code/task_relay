/**
 * 任务归档（看板治理）：终态任务（done/failed/cancelled）→ 归档区（archived_at 时间戳）；
 * 归档任务可「重新放入看板」（unarchive 清 archived_at，状态不变）。
 * 不变量：IDOR 归属校验（非属主/不存在一律 404）；非终态拒绝归档（409 not_terminal）；
 * 状态机不动（归档与执行状态正交，TASK_TRANSITIONS 零改动）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import {
  createProject,
  createTask,
  createUser,
  openDatabase,
  type HubDb,
} from '../src/db/index.js';

const SECRET = 'archive-secret-archive-secret-arc-1';
let hub: HubDb;
let app: FastifyInstance;
let dataDir: string;
let dbDir: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-archive-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-archive-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(dbDir, { recursive: true, force: true });
});

async function login(email: string, password = 'longenough1'): Promise<string> {
  if (!hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    hub.db
      .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
      .run(email, hashPassword(password), 'n', 'user', 'active');
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** 种子：用户（login 可能已建，search-or-create）+ 项目 + 指定状态任务（直接置 status，归档逻辑只读该列） */
function seed(email: string, status: string): { projectId: number; publicId: string; taskId: number } {
  const existing = hub.db.prepare('SELECT * FROM users WHERE email = ?').get(email) as { id: number } | undefined;
  const user =
    existing ??
    createUser(hub.db, {
      email,
      password_hash: hashPassword('longenough1'),
      name: 'n',
      role: 'user',
      status: 'active',
    });
  const project = createProject(hub.db, { user_id: user.id, name: `p-${email}`, repo_path: '/w', base_branch: 'm' });
  const task = createTask(hub.db, {
    user_id: user.id,
    project_id: project.id,
    title: `task-${status}`,
    description: null,
    priority: 'medium',
    permission_mode: null,
    timeout_s: null,
    max_budget_usd: null,
    auto_commit_push: 1,
    followup_of: null,
    parent_source: null,
  });
  hub.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id);
  return { projectId: project.id, publicId: task.public_id, taskId: task.id };
}

describe('任务归档：POST /api/tasks/:publicId/archive', () => {
  it('done 任务归档 → 200 返回 task（archived_at 置位）；默认列表排除、archived=true 列表包含', async () => {
    const tok = await login('arc-done@b.co');
    const s = seed('arc-done@b.co', 'done');
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/archive`, headers: auth(tok) });
    expect(res.statusCode).toBe(200);
    const task = res.json().task as { public_id: string; archived_at: string | null };
    expect(task.public_id).toBe(s.publicId);
    expect(task.archived_at).not.toBeNull();

    const board = await app.inject({ method: 'GET', url: '/api/tasks', headers: auth(tok) });
    expect((board.json().tasks as Array<{ public_id: string }>).map((t) => t.public_id)).not.toContain(s.publicId);
    const archived = await app.inject({ method: 'GET', url: '/api/tasks?archived=true', headers: auth(tok) });
    expect((archived.json().tasks as Array<{ public_id: string }>).map((t) => t.public_id)).toContain(s.publicId);
  });

  it('cancelled / failed（终止态）任务可归档', async () => {
    const tok = await login('arc-term@b.co');
    for (const status of ['cancelled', 'failed']) {
      const s = seed('arc-term@b.co', status);
      const res = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/archive`, headers: auth(tok) });
      expect(res.statusCode, status).toBe(200);
      expect((res.json().task as { archived_at: string | null }).archived_at).not.toBeNull();
    }
  });

  it('非终态（pending/running/interrupted）→ 409 not_terminal', async () => {
    const tok = await login('arc-active@b.co');
    for (const status of ['pending', 'running', 'interrupted']) {
      const s = seed('arc-active@b.co', status);
      const res = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/archive`, headers: auth(tok) });
      expect(res.statusCode, status).toBe(409);
      expect(res.json().error).toBe('not_terminal');
    }
  });

  it('重复归档 → 409 already_archived', async () => {
    const tok = await login('arc-twice@b.co');
    const s = seed('arc-twice@b.co', 'done');
    const first = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/archive`, headers: auth(tok) });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/archive`, headers: auth(tok) });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe('already_archived');
  });

  it('IDOR：非属主归档 → 404；不存在 → 404（not_found 语义，不给 403）', async () => {
    const ownerTok = await login('arc-owner@b.co');
    const thiefTok = await login('arc-thief@b.co');
    const s = seed('arc-owner@b.co', 'done');
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/archive`, headers: auth(thiefTok) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
    // 404 不泄漏存在性：owner 侧任务未被归档
    const row = hub.db.prepare('SELECT archived_at FROM tasks WHERE id = ?').get(s.taskId) as { archived_at: string | null };
    expect(row.archived_at).toBeNull();
    const missing = await app.inject({ method: 'POST', url: '/api/tasks/T-9999999/archive', headers: auth(ownerTok) });
    expect(missing.statusCode).toBe(404);
  });
});

describe('任务解档（重新放入看板）：POST /api/tasks/:publicId/unarchive', () => {
  it('归档任务解档 → 200（archived_at 清空，状态保持）；回到默认列表、离开归档列表', async () => {
    const tok = await login('arc-un@b.co');
    const s = seed('arc-un@b.co', 'done');
    await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/archive`, headers: auth(tok) });
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/unarchive`, headers: auth(tok) });
    expect(res.statusCode).toBe(200);
    const task = res.json().task as { public_id: string; status: string; archived_at: string | null };
    expect(task.archived_at).toBeNull();
    expect(task.status).toBe('done'); // 状态机不动：解档只清 archived_at

    const board = await app.inject({ method: 'GET', url: '/api/tasks', headers: auth(tok) });
    expect((board.json().tasks as Array<{ public_id: string }>).map((t) => t.public_id)).toContain(s.publicId);
    const archived = await app.inject({ method: 'GET', url: '/api/tasks?archived=true', headers: auth(tok) });
    expect((archived.json().tasks as Array<{ public_id: string }>).map((t) => t.public_id)).not.toContain(s.publicId);
  });

  it('未归档任务解档 → 409 not_archived', async () => {
    const tok = await login('arc-un2@b.co');
    const s = seed('arc-un2@b.co', 'done');
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/unarchive`, headers: auth(tok) });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('not_archived');
  });

  it('IDOR：非属主解档 → 404', async () => {
    const ownerTok = await login('arc-owner2@b.co');
    const thiefTok = await login('arc-thief2@b.co');
    const s = seed('arc-owner2@b.co', 'done');
    await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/archive`, headers: auth(ownerTok) });
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${s.publicId}/unarchive`, headers: auth(thiefTok) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
    // 归属校验先于状态校验：owner 侧任务确已归档（thief 的 404 不是 not_archived 泄漏）
    const row = hub.db.prepare('SELECT archived_at FROM tasks WHERE id = ?').get(s.taskId) as { archived_at: string | null };
    expect(row.archived_at).not.toBeNull();
  });
});

describe('归档列表过滤', () => {
  it('GET /api/tasks?archived=false → 非归档任务（查询串 "false" 不被判真，语义不反转）', async () => {
    const tok = await login('arc-false@b.co');
    const s = seed('arc-false@b.co', 'done');
    const res = await app.inject({ method: 'GET', url: '/api/tasks?archived=false', headers: auth(tok) });
    expect(res.statusCode).toBe(200);
    expect((res.json().tasks as Array<{ public_id: string }>).map((t) => t.public_id)).toContain(s.publicId);
  });
});

describe('归档列表隔离', () => {
  it('archived=true 只返回该用户的归档任务（跨用户隔离）', async () => {
    const tokA = await login('arc-iso-a@b.co');
    const tokB = await login('arc-iso-b@b.co');
    const a = seed('arc-iso-a@b.co', 'done');
    const b = seed('arc-iso-b@b.co', 'done');
    await app.inject({ method: 'POST', url: `/api/tasks/${a.publicId}/archive`, headers: auth(tokA) });
    await app.inject({ method: 'POST', url: `/api/tasks/${b.publicId}/archive`, headers: auth(tokB) });
    const listA = await app.inject({ method: 'GET', url: '/api/tasks?archived=true', headers: auth(tokA) });
    expect((listA.json().tasks as Array<{ public_id: string }>).map((t) => t.public_id)).toEqual([a.publicId]);
    const listB = await app.inject({ method: 'GET', url: '/api/tasks?archived=true', headers: auth(tokB) });
    expect((listB.json().tasks as Array<{ public_id: string }>).map((t) => t.public_id)).toEqual([b.publicId]);
  });
});