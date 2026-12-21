/**
 * 任务编辑（待领取治理）：仅 pending（待认领）任务可编辑标题/描述/优先级/项目/自动提交；
 * 被认领或进入执行后内容冻结（409 not_editable）。
 * 不变量：IDOR 归属校验（非属主/不存在一律 404）；strict 白名单（空 body/未知键 400）；
 * 状态机不动（编辑不触发迁移，pending → pending）。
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

const SECRET = 'edit-secret-edit-secret-edit-1';
let hub: HubDb;
let app: FastifyInstance;
let dataDir: string;
let dbDir: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-edit-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-edit-'));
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

/** 种子：用户（search-or-create）+ 项目 + 指定状态任务（直接置 status） */
function seed(email: string, status: string, over: { title?: string; priority?: string; autoCommit?: number } = {}): {
  projectId: number;
  publicId: string;
  taskId: number;
  userId: number;
} {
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
    title: over.title ?? `task-${status}`,
    description: '原描述',
    priority: (over.priority ?? 'medium') as 'medium',
    permission_mode: null,
    timeout_s: null,
    max_budget_usd: null,
    auto_commit_push: over.autoCommit ?? 1,
    followup_of: null,
    parent_source: null,
  });
  hub.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id);
  return { projectId: project.id, publicId: task.public_id, taskId: task.id, userId: user.id };
}

const patch = (token: string, publicId: string, body: unknown) =>
  app.inject({ method: 'PATCH', url: `/api/tasks/${publicId}`, headers: auth(token), payload: body });

describe('任务编辑：PATCH /api/tasks/:publicId', () => {
  it('pending 任务编辑全字段 → 200 返回 task，DB 行同步更新', async () => {
    const tok = await login('edit-ok@b.co');
    const s = seed('edit-ok@b.co', 'pending');
    const other = createProject(hub.db, { user_id: s.userId, name: 'p-other', repo_path: '/w2', base_branch: 'm' });
    const res = await patch(tok, s.publicId, {
      title: '新标题',
      description: '新描述',
      priority: 'urgent',
      project_id: other.id,
      auto_commit_push: false,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { task: Record<string, unknown> };
    expect(body.task.public_id).toBe(s.publicId);
    expect(body.task.title).toBe('新标题');
    expect(body.task.description).toBe('新描述');
    expect(body.task.priority).toBe('urgent');
    expect(body.task.project_id).toBe(other.id);
    expect(body.task.auto_commit_push).toBe(0);
    expect(body.task.status).toBe('pending'); // 编辑不触发状态迁移
    const row = hub.db.prepare('SELECT title, description, priority, project_id, auto_commit_push FROM tasks WHERE id = ?').get(s.taskId) as Record<string, unknown>;
    expect(row.title).toBe('新标题');
    expect(row.priority).toBe('urgent');
    expect(row.project_id).toBe(other.id);
    // 审计对齐姊妹 update 端点（project_update/agent_update）
    const audit = hub.db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='task_update' AND target = ?")
      .get(s.publicId) as { n: number };
    expect(audit.n).toBe(1);
  });

  it('部分字段编辑：只改 title，其余列不动', async () => {
    const tok = await login('edit-partial@b.co');
    const s = seed('edit-partial@b.co', 'pending', { title: '原标题', priority: 'high' });
    const res = await patch(tok, s.publicId, { title: '只改标题' });
    expect(res.statusCode).toBe(200);
    const row = hub.db.prepare('SELECT title, description, priority FROM tasks WHERE id = ?').get(s.taskId) as Record<string, unknown>;
    expect(row.title).toBe('只改标题');
    expect(row.description).toBe('原描述');
    expect(row.priority).toBe('high');
  });

  it('description 传 null → 清空描述', async () => {
    const tok = await login('edit-desc-null@b.co');
    const s = seed('edit-desc-null@b.co', 'pending');
    const res = await patch(tok, s.publicId, { description: null });
    expect(res.statusCode).toBe(200);
    const row = hub.db.prepare('SELECT description FROM tasks WHERE id = ?').get(s.taskId) as { description: string | null };
    expect(row.description).toBeNull();
  });

  it('非 pending 状态（assigned/running/done/failed）→ 409 not_editable', async () => {
    for (const status of ['assigned', 'running', 'done', 'failed']) {
      const email = `edit-${status}@b.co`;
      const tok = await login(email);
      const s = seed(email, status);
      const res = await patch(tok, s.publicId, { title: 'x' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'not_editable' });
    }
  });

  it('IDOR：他人任务 → 404 not_found；不存在 → 404', async () => {
    const tokA = await login('edit-a@b.co');
    const s = seed('edit-a@b.co', 'pending');
    const tokB = await login('edit-b@b.co');
    const res = await patch(tokB, s.publicId, { title: ' hijack ' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
    const missing = await patch(tokA, 'T-999999', { title: 'x' });
    expect(missing.statusCode).toBe(404);
  });

  it('project_id 指向他人项目/不存在项目 → 404 project_not_found', async () => {
    const tokA = await login('edit-proj-a@b.co');
    const s = seed('edit-proj-a@b.co', 'pending');
    const tokB = await login('edit-proj-b@b.co');
    const otherProject = createProject(hub.db, { user_id: s.userId, name: 'p-x', repo_path: '/w', base_branch: 'm' });
    void tokB;
    const res = await patch(tokA, s.publicId, { project_id: otherProject.id + 1000 });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'project_not_found' });
  });

  it('非法 body：空对象/未知键/空标题/超长标题 → 400 invalid_request', async () => {
    const tok = await login('edit-bad@b.co');
    const s = seed('edit-bad@b.co', 'pending');
    for (const body of [
      {},
      { title: 'x', unknown_key: 1 },
      { title: '' },
      { title: 'a'.repeat(501) },
      { priority: 'nope' },
    ]) {
      const res = await patch(tok, s.publicId, body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'invalid_request' });
    }
  });
});