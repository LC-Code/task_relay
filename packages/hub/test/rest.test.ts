import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { generateAgentToken } from '../src/auth/tokens.js';
import { hashPassword } from '../src/auth/password.js';
import {
  assignTask,
  createAgent,
  createProject,
  createTask,
  createUser,
  insertArtifact,
  insertMessage,
  openDatabase,
  updateTaskStatus,
  type HubDb,
} from '../src/db/index.js';

const SECRET = 'rest-secret-rest-secret-rest-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dataDir: string;
let dbDir: string;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]);

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-rest-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-rest-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(dbDir, { recursive: true, force: true });
});

async function login(email: string, password = 'longenough1'): Promise<string> {
  // 直接建用户（绕过注册路由限速；注册路由本身另有测试覆盖）
  if (!hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    hub.db.prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)').run(email, hashPassword(password), 'n', 'user', 'active');
  } else {
    hub.db.prepare("UPDATE users SET status = 'active' WHERE email = ?").run(email);
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function multipartBody(fields: Record<string, string>, file: { filename: string; content: Buffer }): { body: Buffer; boundary: string } {
  const boundary = '----trboundary123';
  let head = '';
  for (const [k, v] of Object.entries(fields)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: image/png\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  return { body: Buffer.concat([Buffer.from(head, 'utf8'), file.content, Buffer.from(tail, 'utf8')]), boundary };
}

describe('REST：projects/agents（IDOR 与 token 一次性）', () => {
  it('项目 CRUD + 跨用户 404', async () => {
    const a = await login('ra@b.co');
    const b = await login('rb@b.co');
    const created = await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p', repo_path: '/w', base_branch: 'm' } });
    expect(created.statusCode).toBe(201);
    const pid = created.json().project.id as number;
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: auth(b) })).json().projects).toEqual([]);
    expect((await app.inject({ method: 'GET', url: `/api/projects/${pid}`, headers: auth(b) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/projects/${pid}`, headers: auth(a) })).statusCode).toBe(200);
  });

  it('agent 创建一次性 token；列表仅掩码；跨项目 404；删除 agent → running 任务 interrupted', async () => {
    const a = await login('ra2@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p2', repo_path: '/w2', base_branch: 'm' } })).json().project;
    const created = await app.inject({ method: 'POST', url: '/api/agents', headers: auth(a), payload: { name: 'ag', project_id: proj.id } });
    expect(created.statusCode).toBe(201);
    expect(created.json().token.startsWith('tr_')).toBe(true);
    const list = await app.inject({ method: 'GET', url: '/api/agents', headers: auth(a) });
    expect(list.json().agents[0].token_hash).toBeUndefined();
    expect(list.json().agents[0].key_mask).toContain('••••');
    const agentId = created.json().agent.id as number;

    // 任务 assigned 给该 agent → 删除 agent 后 interrupted
    const task = createTask(hub.db, { user_id: (hub.db.prepare("SELECT id FROM users WHERE email='ra2@b.co'").get() as { id: number }).id, project_id: proj.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='ra2@b.co'").get() as { id: number }).id;
    assignTask(hub.db, task.id, uid, agentId);
    updateTaskStatus(hub.db, task.id, uid, ['assigned'], 'running');
    const del = await app.inject({ method: 'DELETE', url: `/api/agents/${agentId}`, headers: auth(a) });
    expect(del.statusCode).toBe(204);
    const row = hub.db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id) as { status: string };
    expect(row.status).toBe('interrupted');

    // 跨项目创建 agent 404
    const bProj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(await login('rb2@b.co')), payload: { name: 'pb', repo_path: '/wb', base_branch: 'm' } })).json().project;
    expect((await app.inject({ method: 'POST', url: '/api/agents', headers: auth(a), payload: { name: 'x', project_id: bProj.id } })).statusCode).toBe(404);
  });
});

describe('REST：tasks 生命周期 + 消息/答复 + 接续 + 事件', () => {
  it('创建/详情/取消/重排队/接续/跨用户 404', async () => {
    const a = await login('rc@b.co');
    const b = await login('rd@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p3', repo_path: '/w3', base_branch: 'm' } })).json().project;
    const created = await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't1' } });
    expect(created.statusCode).toBe(201);
    const pub = created.json().task.public_id as string;
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${pub}`, headers: auth(b) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${pub}/cancel`, headers: auth(b) })).statusCode).toBe(404);
    const cancel = await app.inject({ method: 'POST', url: `/api/tasks/${pub}/cancel`, headers: auth(a) });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().wasRunning).toBe(false);

    const t2 = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't2' } })).json().task;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='rc@b.co'").get() as { id: number }).id;
    updateTaskStatus(hub.db, t2.id, uid, ['pending'], 'interrupted');
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${t2.public_id}/requeue`, headers: auth(a) })).statusCode).toBe(200);
    expect((hub.db.prepare('SELECT status FROM tasks WHERE id = ?').get(t2.id) as { status: string }).status).toBe('pending');

    const follow = await app.inject({ method: 'POST', url: `/api/tasks/${t2.public_id}/followup`, headers: auth(a), payload: { title: 'follow' } });
    expect(follow.statusCode).toBe(201);
    const followRow = hub.db.prepare('SELECT followup_of FROM tasks WHERE id = ?').get(follow.json().task.id) as { followup_of: number };
    expect(followRow.followup_of).toBe(t2.id);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${t2.public_id}/followup`, headers: auth(b), payload: {} })).statusCode).toBe(404);
  });

  it('waiting_confirm 答复环 + 评论消息 + 事件游标', async () => {
    const a = await login('re@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p4', repo_path: '/w4', base_branch: 'm' } })).json().project;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='re@b.co'").get() as { id: number }).id;
    const task = createTask(hub.db, { user_id: uid, project_id: proj.id, title: 'ask', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const q = insertMessage(hub.db, { task_id: task.id, author_type: 'agent', author_id: null, kind: 'question', content: '选哪个', options: ['A', 'B'], meta: null });
    updateTaskStatus(hub.db, task.id, uid, ['pending'], 'waiting_confirm');
    const answered = await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/messages`, headers: auth(a), payload: { content: 'A' } });
    expect(answered.statusCode).toBe(200);
    expect(answered.json().answered).toBe(true);
    expect((hub.db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id) as { status: string }).status).toBe('running');
    const meta = hub.db.prepare('SELECT meta_json FROM messages WHERE id = ?').get(q.id) as { meta_json: string };
    expect(JSON.parse(meta.meta_json)).toMatchObject({ answered: true, answered_option: 'A' });

    const comment = await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/messages`, headers: auth(a), payload: { content: '继续' } });
    expect(comment.statusCode).toBe(201);
    const msgs = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}/messages?after=0&limit=10`, headers: auth(a) });
    expect(msgs.json().messages.length).toBe(2);

    hub.db.prepare('INSERT INTO task_events (task_id, seq, type, payload) VALUES (?, 0, ?, ?)').run(task.id, 'text', '{}');
    const events = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}/events?after_seq=-1`, headers: auth(a) });
    expect(events.json().events).toHaveLength(1);
  });
});

describe('REST：artifacts（下载安全 + agent 上传归属）', () => {
  it('html 产物 attachment；跨用户 404；agent 上传归属校验', async () => {
    const a = await login('rf@b.co');
    const b = await login('rg@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p5', repo_path: '/w5', base_branch: 'm' } })).json().project;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='rf@b.co'").get() as { id: number }).id;
    const task = createTask(hub.db, { user_id: uid, project_id: proj.id, title: 'art', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const storage = `artifacts/${uid}/${task.public_id}/page.html`;
    mkdirSync(join(dataDir, 'artifacts', String(uid), task.public_id), { recursive: true });
    writeFileSync(join(dataDir, storage), '<html><body>hi</body></html>');
    const art = insertArtifact(hub.db, { task_id: task.id, user_id: uid, filename: 'page.html', title: null, kind: 'html', mime_type: 'text/html', size: 27, storage_path: storage, sha256: 'd'.repeat(64) });
    const dl = await app.inject({ method: 'GET', url: `/api/artifacts/${art.id}`, headers: auth(a) });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toContain('attachment');
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    expect((await app.inject({ method: 'GET', url: `/api/artifacts/${art.id}`, headers: auth(b) })).statusCode).toBe(404);

    // agent 上传：归属校验（task.agent_id 必须等于上传 agent）
    const { token, hash } = generateAgentToken();
    const agent = createAgent(hub.db, { user_id: uid, project_id: proj.id, name: 'up', token_hash: hash, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    assignTask(hub.db, task.id, uid, agent.id);
    const { body, boundary } = multipartBody({ task_id: task.public_id, kind: 'screenshot', title: '截图' }, { filename: 'shot.png', content: PNG });
    const up = await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-agent-key': `Bearer ${token}` },
      payload: body,
    });
    expect(up.statusCode).toBe(201);
    expect(up.json().artifact.kind).toBe('screenshot');
    // 未分配给该 agent 的任务 → 403
    const task2 = createTask(hub.db, { user_id: uid, project_id: proj.id, title: 'art2', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const { body: body2, boundary: b2 } = multipartBody({ task_id: task2.public_id, kind: 'screenshot' }, { filename: 's2.png', content: PNG });
    const up2 = await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${b2}`, 'x-agent-key': `Bearer ${token}` },
      payload: body2,
    });
    expect(up2.statusCode).toBe(403);
    // 无 key（multipart 形态正确）→ 401
    const { body: body3, boundary: b3 } = multipartBody({ task_id: task.public_id, kind: 'screenshot' }, { filename: 's3.png', content: PNG });
    expect((await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${b3}` },
      payload: body3,
    })).statusCode).toBe(401);
  });
});

describe('REST：负向路径补覆盖', () => {
  it('无效 body/参数 → 400/404/409', async () => {
    const a = await login('rn@b.co');
    expect((await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: '' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/agents', headers: auth(a), payload: { name: 'x' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/projects/abc', headers: auth(a) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/tasks?project_id=abc', headers: auth(a) })).json().tasks).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { title: 'x' } })).statusCode).toBe(400);
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'pn', repo_path: '/wn', base_branch: 'm' } })).json().project;
    const task = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't' } })).json().task;
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/messages`, headers: auth(a), payload: { content: '' } })).statusCode).toBe(400);
    // 取消两次：第二次 409
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/cancel`, headers: auth(a) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/cancel`, headers: auth(a) })).statusCode).toBe(409);
    // 重排队 running 态 409
    const t2 = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't2' } })).json().task;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='rn@b.co'").get() as { id: number }).id;
    updateTaskStatus(hub.db, t2.id, uid, ['pending'], 'running');
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${t2.public_id}/requeue`, headers: auth(a) })).statusCode).toBe(409);
    // artifacts 查询缺 task_id → 404
    expect((await app.inject({ method: 'GET', url: '/api/artifacts', headers: auth(a) })).statusCode).toBe(404);
    // schedules PUT 非法 cron / 非法 body
    const sched = (await app.inject({ method: 'POST', url: '/api/schedules', headers: auth(a), payload: { name: 's', cron: '0 9 * * *', timezone: 'UTC', prompt_template: 'p', project_id: proj.id } })).json().schedule;
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${sched.id}`, headers: auth(a), payload: { cron: 'bad' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${sched.id}`, headers: auth(a), payload: { evil: 1 } })).statusCode).toBe(400);
    // agent 上传 kind 非法 → 400
    const { token, hash } = generateAgentToken();
    createAgent(hub.db, { user_id: uid, project_id: proj.id, name: 'k', token_hash: hash, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    const t3 = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't3' } })).json().task;
    assignTask(hub.db, t3.id, uid, (hub.db.prepare("SELECT id FROM agents WHERE name='k'").get() as { id: number }).id);
    const { body, boundary } = multipartBody({ task_id: t3.public_id, kind: 'bogus' }, { filename: 'x.png', content: PNG });
    expect((await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-agent-key': `Bearer ${token}` },
      payload: body,
    })).statusCode).toBe(400);
  });
});

describe('REST：schedules + wechat 桩', () => {
  it('CRUD + 非法 cron 400 + 跨用户 404', async () => {
    const a = await login('rh@b.co');
    const b = await login('ri@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p6', repo_path: '/w6', base_branch: 'm' } })).json().project;
    const created = await app.inject({ method: 'POST', url: '/api/schedules', headers: auth(a), payload: { name: 'daily', cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt_template: '日报', project_id: proj.id } });
    expect(created.statusCode).toBe(201);
    const sid = created.json().schedule.id as number;
    expect((await app.inject({ method: 'POST', url: '/api/schedules', headers: auth(a), payload: { name: 'x', cron: 'bogus', timezone: 'UTC', prompt_template: 'p', project_id: proj.id } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${sid}`, headers: auth(b), payload: { name: 'hijack' } })).statusCode).toBe(404);
    const put = await app.inject({ method: 'PUT', url: `/api/schedules/${sid}`, headers: auth(a), payload: { enabled: false } });
    expect(put.statusCode).toBe(200);
    expect((hub.db.prepare('SELECT enabled FROM schedules WHERE id = ?').get(sid) as { enabled: number }).enabled).toBe(0);
    expect((await app.inject({ method: 'DELETE', url: `/api/schedules/${sid}`, headers: auth(a) })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'x' } })).statusCode).toBe(501);
  });
});