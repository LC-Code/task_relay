import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket as WSClient } from 'ws';
import { WebSocket } from 'ws';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { generateAgentToken, signSession } from '../src/auth/tokens.js';
import { hashPassword } from '../src/auth/password.js';
import {
  createAgent,
  createProject,
  createTask,
  createUser,
  openDatabase,
  updateTaskStatus,
  type HubDb,
} from '../src/db/index.js';

const SECRET = 'integration-secret-integration-secret-1';
let hub: HubDb;
let db: import('better-sqlite3').Database;
let app: FastifyInstance;
let port: number;
let dbDir: string;

const once = (socket: WSClient, pred: (m: Record<string, unknown>) => boolean, label = 'msg', timeoutMs = 4000): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`once timeout: ${label}`)), timeoutMs);
    const handler = (raw: Buffer): void => {
      const m = JSON.parse(String(raw)) as Record<string, unknown>;
      if (pred(m)) {
        clearTimeout(timer);
        socket.off('message', handler);
        resolve(m);
      }
    };
    socket.on('message', handler);
  });

const closedWith = (socket: WSClient): Promise<number> =>
  new Promise((resolve) => socket.on('close', (code: number) => resolve(code)));

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-ws-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  db = hub.db;
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
});

async function makeUser(email: string, admin = false): Promise<string> {
  await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: 'longenough1', name: 'n' } });
  if (admin) {
    const u = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number };
    db.prepare("UPDATE users SET status='active', role='admin' WHERE id=?").run(u.id);
  } else {
    const u = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number };
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(u.id);
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'longenough1' } });
  return r.json().token as string;
}

function stack(userId: number) {
  const p = createProject(hub.db, { user_id: userId, name: 'p', repo_path: '/home/u/proj', base_branch: 'main' });
  const { token, hash } = generateAgentToken();
  const agent = createAgent(hub.db, { user_id: userId, project_id: p.id, name: 'a', token_hash: hash, key_mask: 'm', allowed_workdirs: ['/home/u'], max_concurrency: 1 });
  return { p, agent, token };
}

function mkTask(userId: number, projectId: number, title = 't') {
  return createTask(hub.db, { user_id: userId, project_id: projectId, title, description: 'desc', priority: 'medium', permission_mode: null, timeout_s: 600, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
}

describe('WS 集成（agent 通道 + 用户推送 + ticket）', () => {
  it('hello→hello_ok→assign→started→event→complete 全链路推送', async () => {
    const jwt = await makeUser('u1@b.co');
    const userId = (db.prepare('SELECT id FROM users WHERE email = ?').get('u1@b.co') as { id: number }).id;
    const { p, agent, token } = stack(userId);
    const task = mkTask(userId, p.id);
    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket;
    const userWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => userWs.once('open', r));

    const agentWs = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => agentWs.once('open', r));
    agentWs.send(JSON.stringify({
      type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: p.id,
      allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [],
    }));
    // hello_ok 与 assign 同 tick 发出：监听必须先于 await 注册（竞态防护）
    const assignP = once(agentWs, (m) => m.type === 'assign', 'agent-assign');
    const assignedP = once(userWs, (m) => m.type === 'task.status' && m.status === 'assigned', 'user-assigned');
    const helloOk = await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    expect(helloOk.executor_type).toBe('claude');
    const assignFrame = await assignP;
    expect(assignFrame.task_id).toBe(task.public_id);
    expect(assignFrame.workdir).toBe('/home/u/proj');
    await assignedP;

    agentWs.send(JSON.stringify({ type: 'started', task_id: task.public_id, session_id: 'sid-1' }));
    await once(userWs, (m) => m.type === 'task.status' && m.status === 'running', 'user-running');

    agentWs.send(JSON.stringify({ type: 'event_batch', task_id: task.public_id, events: [{ seq: 0, type: 'text', payload: { text: 'hi' } }, { seq: 0, type: 'text', payload: { text: 'dup' } }] }));
    const ev = await once(userWs, (m) => m.type === 'task.event', 'user-event');
    expect(ev.seq).toBe(0);
    // 重复 seq 幂等：仅一条事件落库
    const evCount = (hub.db.prepare('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?').get(task.id) as { n: number }).n;
    expect(evCount).toBe(1);

    agentWs.send(JSON.stringify({ type: 'complete', task_id: task.public_id, session_id: 'sid-1', result: 'ok', cost_usd: 0.1 }));
    await once(userWs, (m) => m.type === 'task.status' && m.status === 'done', 'user-done');
    const row = hub.db.prepare('SELECT status, result_summary FROM tasks WHERE id = ?').get(task.id) as { status: string; result_summary: string };
    expect(row).toMatchObject({ status: 'done', result_summary: 'ok' });

    userWs.close();
    agentWs.close();
  });

  it('终态再派发：第一个任务 complete 后第二个自动 assigned（不饿死队列）', async () => {
    const jwt = await makeUser('re-dispatch@b.co');
    const userId = (db.prepare('SELECT id FROM users WHERE email = ?').get('re-dispatch@b.co') as { id: number }).id;
    const { agent, token } = stack(userId);
    const projId = (db.prepare('SELECT id FROM projects WHERE user_id = ?').get(userId) as { id: number }).id;
    const t1 = mkTask(userId, projId, 'first');
    const t2 = mkTask(userId, projId, 'second');
    void agent;
    const agentWs = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => agentWs.once('open', r));
    const assign2 = once(agentWs, (m) => m.type === 'assign' && m.task_id === t2.public_id, 'assign-second');
    agentWs.send(JSON.stringify({ type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: projId, allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [] }));
    await once(agentWs, (m) => m.type === 'assign' && m.task_id === t1.public_id, 'assign-first');
    agentWs.send(JSON.stringify({ type: 'started', task_id: t1.public_id, session_id: 'sid-r' }));
    agentWs.send(JSON.stringify({ type: 'complete', task_id: t1.public_id, session_id: 'sid-r', result: 'ok', cost_usd: 0.1 }));
    await assign2;
    const row2 = db.prepare('SELECT status FROM tasks WHERE id = ?').get(t2.id) as { status: string };
    expect(row2.status).toBe('assigned');
    agentWs.close();
  });

  it('ticket 单次-use：二次使用被 4401 关闭', async () => {
    const jwt = await makeUser('u2@b.co');
    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket;
    const first = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => first.once('open', r));
    first.close();
    await new Promise((r) => setTimeout(r, 100));
    const second = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    expect(await closedWith(second)).toBe(4401);
  });

  it('supersession：同 token 第二连接 → 旧连接 4410', async () => {
    const userId = (createUser(hub.db, { email: 'u3@b.co', password_hash: 'h', name: 'n', role: 'user', status: 'active' })).id;
    const { token } = stack(userId);
    const first = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => first.once('open', r));
    // 旧连接先 hello 注册（supersede 语义以 hello 为凭）
    first.send(JSON.stringify({
      type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: 1,
      allowed_workdirs: [], max_concurrency: 1, running_tasks: [], completed_pending: [],
    }));
    await once(first, (m) => m.type === 'hello_ok', 'first hello_ok');
    const closeP = closedWith(first);
    const second = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => second.once('open', r));
    // 仅升级未 hello 不踢旧连接；hello 后才 supersede（verifier SPEC 语义）
    second.send(JSON.stringify({
      type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: 1,
      allowed_workdirs: [], max_concurrency: 1, running_tasks: [], completed_pending: [],
    }));
    expect(await closeP).toBe(4410);
    second.close();
  });

  it('对账：completed_pending × 终态 → reconcile_reject', async () => {
    const userId = (createUser(hub.db, { email: 'u4@b.co', password_hash: 'h', name: 'n', role: 'user', status: 'active' })).id;
    const { p, token } = stack(userId);
    const task = mkTask(userId, p.id, 'done-task');
    updateTaskStatus(hub.db, task.id, userId, ['pending'], 'done');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({
      type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: p.id,
      allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [task.public_id],
    }));
    const reject = await once(ws, (m) => m.type === 'reconcile_reject');
    expect(reject).toMatchObject({ task_id: task.public_id, reason: 'terminal_state' });
    ws.close();
  });

  it('协议版本不符 → 4409 关闭', async () => {
    const userId = (createUser(hub.db, { email: 'u5@b.co', password_hash: 'h', name: 'n', role: 'user', status: 'active' })).id;
    const { token } = stack(userId);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => ws.once('open', r));
    const closeP = closedWith(ws);
    ws.send(JSON.stringify({
      type: 'hello', protocol: 99, hostname: 'h', version: '0.1.0', project_id: 1,
      allowed_workdirs: [], max_concurrency: 1, running_tasks: [], completed_pending: [],
    }));
    expect(await closeP).toBe(4409);
  });

  it('用户 WS：登出后既有连接被 4401 关闭（token_version 吊销）', async () => {
    const jwt = await makeUser('u6@b.co');
    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => ws.once('open', r));
    const closeP = closedWith(ws);
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${jwt}` } });
    expect(await closeP).toBe(4401);
  });
});

describe('T-28 残留缺口：ignored{unknown_task} 兜底（C）', () => {
  const helloFrame = (projectId: number): string =>
    JSON.stringify({
      type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: projectId,
      allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [],
    });

  const statusOf = (id: number): string => (db.prepare('SELECT status FROM tasks WHERE id = ?').get(id) as { status: string }).status;

  const connectAgent = async (token: string): Promise<WSClient> => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => ws.once('open', r));
    return ws;
  };

  /** 直建 active 用户 + 自签 JWT（绕开 /api/auth/register 的 5/min 限流——同文件多用例共享限流桶） */
  async function seedUser(email: string): Promise<{ userId: number; jwt: string }> {
    const u = createUser(hub.db, { email, password_hash: 'h', name: 'n', role: 'user', status: 'active' });
    const jwt = await signSession(SECRET, { id: u.id, role: 'user', tv: u.token_version });
    return { userId: u.id, jwt };
  }

  it('缺口 C 兜底：ignored{unknown_task} → 本 agent running 任务置 interrupted + 用户推送；already_running 不改状态', async () => {
    const { userId, jwt } = await seedUser('pa-c@b.co');
    const { p, agent, token } = stack(userId);

    // 先连接完成 hello（对账已跑完），再种子 running 任务——避免僵尸分支抢先迁移干扰断言
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');

    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket;
    const userWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => userWs.once('open', r));

    const seedRunning = (title: string) => {
      const t = mkTask(userId, p.id, title);
      db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(agent.id, t.id);
      updateTaskStatus(db, t.id, userId, ['pending'], 'assigned');
      updateTaskStatus(db, t.id, userId, ['assigned'], 'running');
      return t;
    };

    // unknown_task + 本 agent running 任务 → interrupted 浮出（用户可 requeue），不再静默卡死
    const t1 = seedRunning('stuck-running');
    const interruptedP = once(userWs, (m) => m.type === 'task.status' && m.task_id === t1.public_id && m.status === 'interrupted', 'interrupted-push');
    agentWs.send(JSON.stringify({ type: 'ignored', task_id: t1.public_id, reason: 'unknown_task' }));
    await interruptedP;
    expect(statusOf(t1.id)).toBe('interrupted');

    // 对照：already_running 不触发兜底（锁竞争留痕语义不变）
    const t2 = seedRunning('busy-running');
    agentWs.send(JSON.stringify({ type: 'ignored', task_id: t2.public_id, reason: 'already_running' }));
    await new Promise((r) => setTimeout(r, 300));
    expect(statusOf(t2.id)).toBe('running');
    agentWs.close();
    userWs.close();
  }, 15000);
});