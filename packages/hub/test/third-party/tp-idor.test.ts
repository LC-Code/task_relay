/**
 * 第三方验收 B：IDOR 全端点扫描（architecture §4.1/§6 总规则：全部资源路由(:id/:pubId) 与
 * body/查询引用 ID 一律按调用者归属校验，违者 404；PRD §4.1/§6 成功标准「A 访问/引用 B 的
 * task/agent/artifact/schedule（含 body 引用）一律 404」；review-findings-v2 S-H3）。
 * 方法：B 用户 token 访问 A 用户资源——路径参数与 body/查询引用两类全覆盖。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './helpers.js';
import {
  authHeader,
  loginToken,
  mkAgent,
  mkProject,
  mkTask,
  mkUser,
  multipartBody,
  startCtx,
  stopCtx,
} from './helpers.js';
import { insertArtifact } from '../../src/db/index.js';

let ctx: Ctx;
let tokA: string;
let tokB: string;
let idA: number;
let idB: number;
let projA: { id: number };
let projB: { id: number };
let agentA: { id: number };
let tokenA: string;
let taskA: { id: number; public_id: string };
let taskB: { id: number; public_id: string };
let artA: { id: number };
let schedB: { id: number };

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]);

beforeAll(async () => {
  ctx = await startCtx('idor');
  const { db, app } = ctx;
  idA = mkUser(db, 'idor-a@tp.test').id;
  idB = mkUser(db, 'idor-b@tp.test').id;
  projA = mkProject(db, idA, '/home/a/proj');
  projB = mkProject(db, idB, '/home/b/proj');
  const ag = mkAgent(db, idA, projA.id);
  agentA = ag.agent;
  tokenA = ag.token;
  taskA = mkTask(db, idA, projA.id, 'A-task');
  taskB = mkTask(db, idB, projB.id, 'B-task');
  artA = insertArtifact(db, {
    task_id: taskA.id,
    user_id: idA,
    filename: 'a.png',
    title: null,
    kind: 'screenshot',
    mime_type: 'image/png',
    size: PNG.length,
    storage_path: `artifacts/${idA}/${taskA.public_id}/never-written.png`,
    sha256: 'a'.repeat(64),
  });
  const sb = await app.inject({
    method: 'POST',
    url: '/api/schedules',
    headers: authHeader(await loginToken(app, 'idor-b@tp.test')),
    payload: { name: 'sB', cron: '0 9 * * *', timezone: 'UTC', prompt_template: 'p', project_id: projB.id },
  });
  schedB = sb.json().schedule;
  tokA = await loginToken(app, 'idor-a@tp.test');
  tokB = await loginToken(app, 'idor-b@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

const B = () => authHeader(tokB);

describe('B1 路径参数 :id/:pubId 跨用户 → 404', () => {
  it('projects/agents/tasks/messages/events/artifacts/schedules 全路由', async () => {
    const { app } = ctx;
    expect((await app.inject({ method: 'GET', url: `/api/projects/${projA.id}`, headers: B() })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/agents/${agentA.id}`, headers: B() })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${taskA.public_id}`, headers: B() })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${taskA.public_id}/cancel`, headers: B() })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${taskA.public_id}/requeue`, headers: B() })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${taskA.public_id}/followup`, headers: B(), payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${taskA.public_id}/messages`, headers: B(), payload: { content: 'x' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${taskA.public_id}/messages`, headers: B() })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${taskA.public_id}/events`, headers: B() })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/artifacts/${artA.id}`, headers: B() })).statusCode).toBe(404);
    // A 的资源对 B 不可删改后仍存在（防 404 之外副作用）
    expect((await app.inject({ method: 'DELETE', url: `/api/schedules/${schedB.id}`, headers: authHeader(tokA) })).statusCode).toBe(404);
  });

  it('无 token / 伪 token → 401', async () => {
    const { app } = ctx;
    expect((await app.inject({ method: 'GET', url: '/api/tasks' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/tasks', headers: authHeader('not-a-jwt') })).statusCode).toBe(401);
  });
});

describe('B2 body/查询引用实体 ID 跨用户 → 404（S-H3 总规则）', () => {
  it('tasks：project_id / followup_of / parent_source 引用他人资源', async () => {
    const { app } = ctx;
    const r1 = await app.inject({ method: 'POST', url: '/api/tasks', headers: B(), payload: { project_id: projA.id, title: 'x' } });
    expect(r1.statusCode).toBe(404);
    const r2 = await app.inject({ method: 'POST', url: '/api/tasks', headers: B(), payload: { project_id: projB.id, title: 'x', followup_of: taskA.public_id } });
    expect(r2.statusCode).toBe(404);
    const r3 = await app.inject({ method: 'POST', url: '/api/tasks', headers: B(), payload: { project_id: projB.id, title: 'x', parent_source: taskA.public_id } });
    expect(r3.statusCode).toBe(404);
    // 查询引用：artifacts?task_id=他人任务
    expect((await app.inject({ method: 'GET', url: `/api/artifacts?task_id=${taskA.public_id}`, headers: B() })).statusCode).toBe(404);
    // 列表过滤不泄露：B 按 A 的项目过滤 → 空（B 自己的任务不被 project_id=A 泄露）
    const list = await app.inject({ method: 'GET', url: `/api/tasks?project_id=${projA.id}`, headers: B() });
    expect(list.json().tasks).toEqual([]);
  });

  it('agents/schedules：project_id / agent_id 引用他人资源', async () => {
    const { app, db } = ctx;
    expect((await app.inject({ method: 'POST', url: '/api/agents', headers: B(), payload: { name: 'x', project_id: projA.id } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/schedules', headers: B(), payload: { name: 'x', cron: '0 9 * * *', timezone: 'UTC', prompt_template: 'p', project_id: projA.id } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/schedules', headers: B(), payload: { name: 'x', cron: '0 9 * * *', timezone: 'UTC', prompt_template: 'p', project_id: projB.id, agent_id: agentA.id } })).statusCode).toBe(404);
    void db;
  });

  it('[SPEC] schedules PUT body 引用 project_id/agent_id 他人资源 → 404（IDOR 总规则覆盖 PUT）', async () => {
    const { app, db } = ctx;
    // B 改自己的 schedule，但 body 引用 A 的 project / A 的 agent
    const r1 = await app.inject({ method: 'PUT', url: `/api/schedules/${schedB.id}`, headers: B(), payload: { project_id: projA.id } });
    expect(r1.statusCode, 'PUT project_id 跨用户引用').toBe(404);
    const r2 = await app.inject({ method: 'PUT', url: `/api/schedules/${schedB.id}`, headers: B(), payload: { agent_id: agentA.id } });
    expect(r2.statusCode, 'PUT agent_id 跨用户引用').toBe(404);
    // 副作用核查：即便返回码不符，引用也不得落库
    const row = db.prepare('SELECT project_id, agent_id FROM schedules WHERE id = ?').get(schedB.id) as { project_id: number; agent_id: number | null };
    expect(row.project_id).toBe(projB.id);
    expect(row.agent_id).toBeNull();
  });

  it('agent 上传通道：A 的 agent 对 B 的任务 → 403（task→agent→user 归属）', async () => {
    const { app } = ctx;
    const { body, boundary } = multipartBody({ task_id: taskB.public_id, kind: 'screenshot' }, { filename: 'x.png', content: PNG, contentType: 'image/png' });
    const r = await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-agent-key': `Bearer ${tokenA}` },
      payload: body,
    });
    expect(r.statusCode).toBe(403);
    // 同用户但未指派给该 agent 的任务 → 403
    const taskA2 = mkTask(ctx.db, idA, projA.id, 'A-task2');
    const { body: b2, boundary: bd2 } = multipartBody({ task_id: taskA2.public_id, kind: 'screenshot' }, { filename: 'y.png', content: PNG, contentType: 'image/png' });
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${bd2}`, 'x-agent-key': `Bearer ${tokenA}` },
      payload: b2,
    });
    expect(r2.statusCode).toBe(403);
  });
});

describe('B3 admin 面负向', () => {
  it('非 admin：audit-logs/users 端点 403', async () => {
    const { app, db } = ctx;
    expect((await app.inject({ method: 'GET', url: '/api/audit-logs', headers: B() })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/users/${idB}/approve`, headers: B(), payload: { status: 'active' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/users/${idB}/role`, headers: B(), payload: { role: 'admin' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/users/${idB}/reset-password`, headers: B(), payload: { password: 'whatever12' } })).statusCode).toBe(403);
    void db;
  });
});