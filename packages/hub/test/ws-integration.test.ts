import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import * as chatService from '../src/services/chat-service.js';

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

/* ---------- 共享测试 helper（T-28 块与 assigned 僵尸块共用） ---------- */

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

describe('assigned 僵尸根治（bugreport-assigned-zombie-stuck §6）：对账扩围 + 宽限期 + 限次回队', () => {
  /** 种子一个「派发后从未 started」的任务（assign 帧丢失形态：Hub 侧 assigned、agent 侧无记录）；
   *  ageMs=派发距今毫秒数（宽限期判定依据 assigned_at），attempts=已自动回队次数 */
  const seedZombie = (userId: number, projectId: number, agentId: number, title: string, ageMs: number, attempts = 0) => {
    const t = mkTask(userId, projectId, title);
    db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(agentId, t.id);
    updateTaskStatus(db, t.id, userId, ['pending'], 'assigned'); // CASE 写 assigned_at=now
    db.prepare('UPDATE tasks SET assigned_at = ?, requeue_attempts = ? WHERE id = ?').run(
      new Date(Date.now() - ageMs).toISOString(),
      attempts,
      t.id,
    );
    return t;
  };

  const rowOf = (id: number) =>
    db.prepare('SELECT status, agent_id, requeue_attempts, assigned_at, error FROM tasks WHERE id = ?').get(id) as {
      status: string; agent_id: number | null; requeue_attempts: number; assigned_at: string | null; error: string | null;
    };

  it('assign 帧丢失 → agent 重连对账：超宽限自动回队重派（槽位释放不阻塞队列）+ 审计留痕', async () => {
    const { userId, jwt } = await seedUser('z-recover@b.co');
    const { p, agent, token } = stack(userId);
    const t = seedZombie(userId, p.id, agent.id, 'lost-assign', 200_000); // 派发 200s 前，超 120s 宽限

    // 用户 WS 观察状态推送（回队 pending 浮出 → 重派 assigned）
    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket as string;
    const userWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => userWs.once('open', r));
    const pushes: string[] = [];
    userWs.on('message', (raw: Buffer) => {
      const m = JSON.parse(String(raw)) as { type: string; task_id?: string; status?: string };
      if (m.type === 'task.status' && m.task_id === t.public_id && m.status) pushes.push(m.status);
    });

    // agent 重连（模拟断线后恢复）：hello 空申报 → 对账僵尸扫描 → 回队 + 同 tick 重派
    const agentWs = await connectAgent(token);
    const redispatchP = once(agentWs, (m) => m.type === 'assign' && m.task_id === t.public_id, 'redispatch');
    agentWs.send(helloFrame(p.id));
    const assignFrame = await redispatchP;
    expect(assignFrame.prompt, 'redispatch prompt complete').toBeTruthy();
    await new Promise((r) => setTimeout(r, 300)); // 等推送到达

    const row = rowOf(t.id);
    expect(row.status, '回队后立即重派（不阻塞后续派发）').toBe('assigned');
    expect(row.agent_id).toBe(agent.id);
    expect(row.requeue_attempts, '回队计数 +1').toBe(1);
    expect(Date.now() - Date.parse(row.assigned_at!), '重派刷新 assigned_at（宽限期重算）').toBeLessThan(5_000);
    const audit = db
      .prepare("SELECT * FROM audit_logs WHERE action = 'task_zombie_requeue' AND target = ?")
      .get(t.public_id) as { actor_type: string } | undefined;
    expect(audit, '处置路径写审计').toMatchObject({ actor_type: 'system' });
    expect(pushes).toContain('pending'); // 回队浮出
    expect(pushes).toContain('assigned'); // 重派
    agentWs.close();
    userWs.close();
  }, 15000);

  it('宽限期保护：宽限期内（刚派发 5s）assigned 未申报 → 无操作不误伤', async () => {
    const { userId } = await seedUser('z-grace@b.co');
    const { p, agent, token } = stack(userId);
    const t = seedZombie(userId, p.id, agent.id, 'fresh-assign', 5_000); // 5s < 120s 宽限
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    await new Promise((r) => setTimeout(r, 400));
    const row = rowOf(t.id);
    expect(row.status).toBe('assigned');
    expect(row.requeue_attempts).toBe(0);
    const audits = db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('task_zombie_requeue','task_zombie_fail') AND target = ?")
      .get(t.public_id) as { n: number };
    expect(audits.n, '宽限期内无处置审计').toBe(0);
    agentWs.close();
  }, 15000);

  it('限次已尽：超宽限且已回队 2 次 → failed（error+通知+审计浮出，防无限循环）', async () => {
    const { userId } = await seedUser('z-exhaust@b.co');
    const { p, agent, token } = stack(userId);
    const t = seedZombie(userId, p.id, agent.id, 'exhausted', 200_000, 2); // attempts=2 ≥ 上限
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    await new Promise((r) => setTimeout(r, 400));
    const row = rowOf(t.id);
    expect(row.status).toBe('failed');
    expect(row.error).toContain('派发僵尸');
    expect(row.error).toContain('2 次');
    const notif = db
      .prepare("SELECT * FROM notifications WHERE task_id = ? AND type = 'task_failed'")
      .get(t.id) as { user_id: number } | undefined;
    expect(notif, 'task_failed 通知浮出属主').toMatchObject({ user_id: userId });
    const audit = db
      .prepare("SELECT * FROM audit_logs WHERE action = 'task_zombie_fail' AND target = ?")
      .get(t.public_id) as { actor_type: string } | undefined;
    expect(audit, '处置路径写审计').toMatchObject({ actor_type: 'system' });
    agentWs.close();
  }, 15000);

  it('端到端：REST 建任务真实派发 → agent 从未 started（assign 丢失模拟）→ 重连对账自动恢复', async () => {
    const { userId, jwt } = await seedUser('z-e2e@b.co');
    const { p, agent, token } = stack(userId);
    // agent 先在线，再建任务 → dispatchProject 真实派发（assignTask 写 assigned_at）
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { authorization: `Bearer ${jwt}` },
      payload: { project_id: p.id, title: 'e2e-zombie', description: 'd' },
    });
    expect(r.statusCode).toBe(201);
    const taskId = (r.json().task as { public_id: string }).public_id;
    const assignFrame = await once(agentWs, (m) => m.type === 'assign' && m.task_id === taskId, 'assign');
    expect(assignFrame, '真实派发 assign 帧').toBeTruthy();

    // 模拟 assign 帧丢失（派发窗口内 hub 重启）：agent 侧从未收到/从未 started → hub 侧宽限期已过
    const trow = db.prepare('SELECT id FROM tasks WHERE public_id = ?').get(taskId) as { id: number };
    db.prepare('UPDATE tasks SET assigned_at = ? WHERE id = ?').run(new Date(Date.now() - 200_000).toISOString(), trow.id);

    // agent 重连 → 对账自动恢复（回队 + 重派）
    agentWs.close();
    await new Promise((r) => setTimeout(r, 200));
    const agentWs2 = await connectAgent(token);
    const redispatchP = once(agentWs2, (m) => m.type === 'assign' && m.task_id === taskId, 'redispatch');
    agentWs2.send(helloFrame(p.id));
    await redispatchP;
    const row = rowOf(trow.id);
    expect(row.status).toBe('assigned');
    expect(row.requeue_attempts).toBe(1);
    agentWs2.close();
  }, 20000);
});
/* ---------- chat.event 聊天实时推送（P1 第 8 帧：chat_reply/chat_fail 落库 → 会话属主 user WS） ---------- */

describe('chat.event 聊天实时推送', () => {
  const openUserWs = async (jwt: string): Promise<WSClient> => {
    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket as string;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => ws.once('open', r));
    return ws;
  };

  it('chat_reply 落库 → 属主收 chat.event（载荷=落库 agent 消息行）', async () => {
    const { userId, jwt } = await seedUser('chat-push-reply@b.co');
    const { p, agent, token } = stack(userId);
    const created = chatService.createChatSessionForUser(db, userId, p.id);
    if (!created.ok) throw new Error('session create failed');
    const post = chatService.postChatMessageForUser(db, userId, created.session.id, '问题', agent.id);
    if (!post.ok) throw new Error('post failed');

    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    const frameP = once(userWs, (m) => m.type === 'chat.event', 'chat-event');
    agentWs.send(
      JSON.stringify({ type: 'chat_reply', chat_id: created.session.id, message_id: post.message.id, session_id: 'cli-1', result: '回答内容' }),
    );
    const frame = await frameP;
    expect(frame.session_id).toBe(created.session.id);
    expect(frame.message).toMatchObject({ role: 'agent', kind: 'message', content: '回答内容', status: 'replied', error: null });
    expect(typeof (frame.message as { id: unknown }).id).toBe('number');
    userWs.close();
    agentWs.close();
  });

  it('T-116 提问回合 chat_reply（携 question/options）→ 属主收两条 chat.event：先叙述行再 question 行', async () => {
    const { userId, jwt } = await seedUser('chat-push-question@b.co');
    const { p, agent, token } = stack(userId);
    const created = chatService.createChatSessionForUser(db, userId, p.id);
    if (!created.ok) throw new Error('session create failed');
    const post = chatService.postChatMessageForUser(db, userId, created.session.id, '问题', agent.id);
    if (!post.ok) throw new Error('post failed');

    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    // 双帧由 gateway 同一 handler 内同步连推 → 可能单 TCP 段到达同步 emit：
    // 持久收集 handler 先挂再发帧（once 式「等第一帧再挂第二」存在丢帧竞态）
    const frames: Array<Record<string, unknown>> = [];
    const handler = (raw: Buffer): void => {
      const m = JSON.parse(String(raw)) as Record<string, unknown>;
      if (m.type === 'chat.event') frames.push(m);
    };
    userWs.on('message', handler);
    agentWs.send(
      JSON.stringify({
        type: 'chat_reply',
        chat_id: created.session.id,
        message_id: post.message.id,
        session_id: 'cli-1',
        result: '好的——\nTASK_RELAY_ASK: 用哪种蓝色基调？\nTASK_RELAY_OPTION: 深蓝\nTASK_RELAY_OPTION: 藏蓝',
        question: '用哪种蓝色基调？',
        options: ['深蓝', '藏蓝'],
      }),
    );
    await vi.waitFor(() => expect(frames).toHaveLength(2), { timeout: 4000, interval: 20 });
    userWs.off('message', handler);
    // 第一帧 = 叙述行（标记行已清洁）；第二帧 = question 行（选项落 options_json）
    expect(frames[0].message).toMatchObject({ role: 'agent', kind: 'message', content: '好的——', options_json: null });
    expect(frames[1].message).toMatchObject({
      role: 'agent',
      kind: 'question',
      content: '用哪种蓝色基调？',
      options_json: '["深蓝","藏蓝"]',
    });
    expect(frames[1].session_id).toBe(created.session.id);
    userWs.close();
    agentWs.close();
  });

  it('chat_fail 落库 → chat.event 载荷=failed 回合行（error=reason[:detail]）', async () => {
    const { userId, jwt } = await seedUser('chat-push-fail@b.co');
    const { p, agent, token } = stack(userId);
    const created = chatService.createChatSessionForUser(db, userId, p.id);
    if (!created.ok) throw new Error('session create failed');
    const post = chatService.postChatMessageForUser(db, userId, created.session.id, '问题', agent.id);
    if (!post.ok) throw new Error('post failed');

    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    const frameP = once(userWs, (m) => m.type === 'chat.event', 'chat-event');
    agentWs.send(JSON.stringify({ type: 'chat_fail', chat_id: created.session.id, message_id: post.message.id, reason: 'timeout', detail: '慢' }));
    const frame = await frameP;
    expect(frame.session_id).toBe(created.session.id);
    expect(frame.message).toMatchObject({ id: post.message.id, role: 'user', status: 'failed', error: 'timeout: 慢' });
    userWs.close();
    agentWs.close();
  });

  it('总结回合解析失败 → chat.event 载荷=failed 请求行（parse_failed，面板即时浮出错误）', async () => {
    const { userId, jwt } = await seedUser('chat-push-summary@b.co');
    const { p, agent, token } = stack(userId);
    const created = chatService.createChatSessionForUser(db, userId, p.id);
    if (!created.ok) throw new Error('session create failed');
    const post = chatService.postChatMessageForUser(db, userId, created.session.id, '问题', agent.id);
    if (!post.ok) throw new Error('post failed');
    // 先消解首轮（服务层直落，不经 WS → 不产生推送），再发起总结回合
    chatService.handleChatReply(db, { chat_id: created.session.id, message_id: post.message.id, session_id: 's', result: '回答' }, userId, p.id);
    const req = chatService.requestChatSummaryForUser(db, userId, created.session.id, agent.id);
    if (!req.ok) throw new Error('summary request failed');

    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    const frameP = once(userWs, (m) => m.type === 'chat.event', 'chat-event');
    agentWs.send(JSON.stringify({ type: 'chat_reply', chat_id: created.session.id, message_id: req.message.id, session_id: 'cli-sum', result: '这不是 JSON' }));
    const frame = await frameP;
    expect(frame.message).toMatchObject({ id: req.message.id, kind: 'summarize_request', status: 'failed', error: 'parse_failed' });
    userWs.close();
    agentWs.close();
  });

  it('他人 agent 回传 → 归属不符不推帧（IDOR；回合保持 pending）', async () => {
    const owner = await seedUser('chat-push-owner@b.co');
    const { p, agent } = stack(owner.userId);
    const other = await seedUser('chat-push-intruder@b.co');
    const { token: intruderToken, hash } = generateAgentToken();
    createAgent(hub.db, {
      user_id: other.userId, project_id: p.id, name: 'intruder', token_hash: hash, key_mask: 'm', allowed_workdirs: ['/home/u'], max_concurrency: 1,
    });
    const created = chatService.createChatSessionForUser(db, owner.userId, p.id);
    if (!created.ok) throw new Error('session create failed');
    const post = chatService.postChatMessageForUser(db, owner.userId, created.session.id, '问题', agent.id);
    if (!post.ok) throw new Error('post failed');

    const userWs = await openUserWs(owner.jwt);
    const agentWs = await connectAgent(intruderToken);
    const frameP = once(userWs, (m) => m.type === 'chat.event', 'chat-event', 500);
    agentWs.send(
      JSON.stringify({ type: 'chat_reply', chat_id: created.session.id, message_id: post.message.id, session_id: 's', result: 'r' }),
    );
    await expect(frameP).rejects.toThrow(/once timeout/);
    const turn = db.prepare('SELECT status FROM chat_messages WHERE id = ?').get(post.message.id) as { status: string };
    expect(turn.status).toBe('pending');
    userWs.close();
    agentWs.close();
  });
});

/* ---------- chat_progress 任务进度（T-γ：里程碑帧 → 落库 → 会话属主实时下行） ---------- */

describe('chat_progress 任务进度推送', () => {
  const openUserWs = async (jwt: string): Promise<WSClient> => {
    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket as string;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => ws.once('open', r));
    return ws;
  };

  /** 建会话 + 建任务绑定会话并派发到 agent（assigned：started 帧驱动转 running） */
  const runningBoundTask = (userId: number, projectId: number, agentId: number, title: string) => {
    const created = chatService.createChatSessionForUser(db, userId, projectId);
    if (!created.ok) throw new Error('session create failed');
    const t = mkTask(userId, projectId, title);
    db.prepare('UPDATE tasks SET chat_session_id = ? WHERE id = ?').run(created.session.id, t.id);
    db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(agentId, t.id);
    // 停在 assigned：started 帧触发 assigned→running + hub 落「开始执行」进度（完整生命周期由帧驱动）
    updateTaskStatus(db, t.id, userId, ['pending'], 'assigned');
    return { session: created.session, task: t };
  };

  it('chat_progress 里程碑帧 → 落库 kind=task_progress + 属主收 chat.event；不占会话 busy', async () => {
    const { userId, jwt } = await seedUser('chat-progress-a@b.co');
    const { p, agent, token } = stack(userId);

    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');

    const { session, task } = runningBoundTask(userId, p.id, agent.id, 'progress-task');
    const frameP = once(userWs, (m) => m.type === 'chat.event' && m.session_id === session.id, 'chat-event');
    agentWs.send(JSON.stringify({ type: 'chat_progress', chat_id: session.id, task_id: task.public_id, content: '探索完成：已定位相关文件' }));
    const frame = await frameP;
    expect(frame.message).toMatchObject({ role: 'system', kind: 'task_progress', content: '探索完成：已定位相关文件', status: 'replied', milestone: null });
    // REST 校准（断线重连兜底路径）可见全部进度：GET :id 消息列表含该行
    const rest = await app.inject({ method: 'GET', url: `/api/chat/sessions/${session.id}`, headers: { authorization: `Bearer ${jwt}` } });
    expect((rest.json().messages as Array<{ kind: string; content: string }>).some((m) => m.kind === 'task_progress' && m.content === '探索完成：已定位相关文件')).toBe(true);
    // 纯下行：会话无 pending 回合（不触发 chat_assign、不占 busy）
    const sessRow = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(session.id);
    expect(chatService.hasActivePendingTurn(db, session.id)).toBe(false);
    expect(sessRow).toBeTruthy();

    userWs.close();
    agentWs.close();
  }, 15000);

  it('归属不符（他 agent 回传）→ 不推帧不落库（IDOR）', async () => {
    const owner = await seedUser('chat-progress-owner@b.co');
    const { p, agent } = stack(owner.userId);
    const { userId: intruderId } = await seedUser('chat-progress-intruder@b.co');
    const { token: intruderToken1 } = generateAgentToken();
    void intruderToken1;
    // intruder agent：同项目不同用户（项目同 → 回传帧应被拒）
    const { token: intruderToken, hash } = generateAgentToken();
    createAgent(hub.db, {
      user_id: intruderId, project_id: p.id, name: 'intruder-p', token_hash: hash, key_mask: 'm', allowed_workdirs: ['/home/u'], max_concurrency: 1,
    });
    const { session, task } = runningBoundTask(owner.userId, p.id, agent.id, 'idor-task');

    const ownerWs = await openUserWs(owner.jwt);
    const intruderWs = await connectAgent(intruderToken);
    intruderWs.send(helloFrame(p.id));
    await once(intruderWs, (m) => m.type === 'hello_ok', 'hello_ok');
    const frameP = once(ownerWs, (m) => m.type === 'chat.event' && m.session_id === session.id, 'chat-event', 600);
    intruderWs.send(JSON.stringify({ type: 'chat_progress', chat_id: session.id, task_id: task.public_id, content: '越权' }));
    await expect(frameP).rejects.toThrow(/once timeout/);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND kind = 'task_progress'").get(session.id) as { n: number }).n;
    expect(n).toBe(0);
    ownerWs.close();
    intruderWs.close();
  }, 15000);

  it('hub 固定事件：started/complete 收尾经 chat.event 下行（complete 先落库后转 converted）', async () => {
    const { userId, jwt } = await seedUser('chat-progress-lifecycle@b.co');
    const { p, agent, token } = stack(userId);

    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');

    const { session, task } = runningBoundTask(userId, p.id, agent.id, 'lifecycle-task');
    const events: Array<Record<string, unknown>> = [];
    userWs.on('message', (raw: Buffer) => {
      const m = JSON.parse(String(raw)) as Record<string, unknown>;
      if (m.type === 'chat.event' && m.session_id === session.id) events.push(m);
    });

    // started 帧 → hub 落「开始执行」进度 → chat.event
    agentWs.send(JSON.stringify({ type: 'started', task_id: task.public_id, session_id: 'cli-run' }));
    await new Promise((r) => setTimeout(r, 400));
    // complete 帧 → hub 落「完成」收尾（先落库后转 converted）→ chat.event
    agentWs.send(JSON.stringify({ type: 'complete', task_id: task.public_id, session_id: 'cli-run', result: '交付完成说明' }));
    await new Promise((r) => setTimeout(r, 400));

    const kinds = (events.map((e) => (e.message as { milestone?: string | null }).milestone));
    expect(kinds).toContain('started');
    expect(kinds).toContain('complete');
    const rows = db
      .prepare("SELECT milestone, content FROM chat_messages WHERE chat_session_id = ? AND kind = 'task_progress' ORDER BY id ASC")
      .all(session.id) as Array<{ milestone: string | null; content: string }>;
    expect(rows.find((r) => r.milestone === 'complete')?.content).toContain('交付完成说明');
    expect((db.prepare('SELECT status FROM chat_sessions WHERE id = ?').get(session.id) as { status: string }).status).toBe('converted');
    userWs.close();
    agentWs.close();
  }, 15000);
});

/* ---------- T-δ 执行中用户指令注入：REST 确认 → task_inject 下发 → ack 回执 → hello 对账重发 ---------- */

describe('task_inject 注入通道（T-δ）', () => {
  const openUserWs = async (jwt: string): Promise<WSClient> => {
    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket as string;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => ws.once('open', r));
    return ws;
  };

  /** 建会话 + running 绑定任务（agent 带 inject cap） */
  const runningBound = (userId: number, projectId: number, agentId: number, title: string) => {
    const created = chatService.createChatSessionForUser(db, userId, projectId);
    if (!created.ok) throw new Error('session create failed');
    const t = mkTask(userId, projectId, title);
    db.prepare('UPDATE tasks SET chat_session_id = ?, agent_id = ? WHERE id = ?').run(created.session.id, agentId, t.id);
    updateTaskStatus(db, t.id, userId, ['pending'], 'assigned');
    updateTaskStatus(db, t.id, userId, ['assigned'], 'running');
    db.prepare("UPDATE agents SET caps_json = ? WHERE id = ?").run('["inject"]', agentId);
    return { session: created.session, task: t };
  };

  it('执行期发消息 → 判定 chat_assign（无 resume）→ 判定回执 → 确认注入 → task_inject 下发 + 任务线程留痕推送', async () => {
    const { userId, jwt } = await seedUser('inject-e2e@b.co');
    const { p, agent, token } = stack(userId);
    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    const { session, task } = runningBound(userId, p.id, agent.id, 'inject-e2e-task');

    // 1) 执行期发消息 → agent 收判定 chat_assign（prompt 含判定块、无 session_id）
    const assignP = once(agentWs, (m) => m.type === 'chat_assign', 'verdict-assign');
    const post = await app.inject({
      method: 'POST', url: `/api/chat/sessions/${session.id}/messages`,
      headers: { authorization: `Bearer ${jwt}` }, payload: { content: '把分页改成 20 条/页' },
    });
    expect(post.statusCode).toBe(201);
    expect(post.json().message.inject_state).toBe('judging');
    const assign = await assignP;
    expect(assign.session_id).toBeUndefined();
    expect(String(assign.prompt)).toContain('执行中指令判定');

    // 2) agent 回判定 → 属主收 chat.event（用户行 inject_state=confirm + verdict）
    const confirmP = once(userWs, (m) => m.type === 'chat.event' && m.session_id === session.id && m.message?.inject_state === 'confirm', 'confirm-event');
    agentWs.send(JSON.stringify({
      type: 'chat_reply', chat_id: session.id, message_id: assign.message_id, session_id: 'verdict-sid',
      result: '{"verdict":"task_instruction","reason":"需求变更","suggestion":"建议注入"}',
    }));
    const confirmEv = await confirmP;
    expect(confirmEv.message.verdict).toMatchObject({ verdict: 'task_instruction' });

    // 3) 确认注入 → agent 收 task_inject + 属主收 task.message（留痕）+ 消息行 queued
    const injectP = once(agentWs, (m) => m.type === 'task_inject', 'task-inject');
    const taskMsgP = once(userWs, (m) => m.type === 'task.message' && m.task_id === task.public_id, 'task-message');
    const confirmApi = await app.inject({
      method: 'POST', url: `/api/chat/sessions/${session.id}/messages/${assign.message_id}/inject`,
      headers: { authorization: `Bearer ${jwt}` }, payload: { action: 'inject' },
    });
    expect(confirmApi.statusCode).toBe(200);
    expect(confirmApi.json().message.inject_state).toBe('queued');
    const injectFrame = await injectP;
    expect(injectFrame).toMatchObject({ type: 'task_inject', task_id: task.public_id, message_id: assign.message_id, content: expect.stringContaining('把分页改成 20 条/页') });
    const taskMsg = await taskMsgP;
    expect(taskMsg.message).toMatchObject({ kind: 'comment', author_type: 'user' });
    expect(String(taskMsg.message.content)).toContain('把分页改成 20 条/页');

    // 4) agent 回 ack injected → 属主收 chat.event（inject_state=injected）
    const injectedP = once(userWs, (m) => m.type === 'chat.event' && m.session_id === session.id && m.message?.inject_state === 'injected', 'injected-event');
    agentWs.send(JSON.stringify({ type: 'task_inject_ack', task_id: task.public_id, message_id: assign.message_id, state: 'injected' }));
    const injectedEv = await injectedP;
    expect(injectedEv.message.id).toBe(assign.message_id);

    userWs.close();
    agentWs.close();
  }, 20000);

  it('断线对账：agent 断线期间确认注入（帧丢失）→ 重连 hello → task_inject 重发（不丢指令）→ 幂等 ack', async () => {
    const { userId, jwt } = await seedUser('inject-resend@b.co');
    const { p, agent, token } = stack(userId);
    const { session, task } = runningBound(userId, p.id, agent.id, 'resend-task');
    // 直接经服务层构造 confirm 态 + 确认（模拟 agent 断线窗口：无 WS 连接）
    const info = db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status, inject_state, verdict_json) VALUES (?, 'user', 'message', ?, 'replied', 'confirm', ?)")
      .run(session.id, '断线期间指令', JSON.stringify({ verdict: 'task_instruction', reason: 'r' }));
    const mid = Number(info.lastInsertRowid);
    const conf = chatService.confirmChatInject(db, userId, session.id, mid, 'inject');
    expect(conf.ok).toBe(true);

    // 重连：hello → 收 task_inject 重发帧（先挂监听再 hello——重发在 hello_ok 后立即下发，防监听晚挂丢帧）
    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    const injectP = once(agentWs, (m) => m.type === 'task_inject' && m.message_id === mid, 'resend-inject');
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    const injectFrame = await injectP;
    expect(injectFrame.task_id).toBe(task.public_id);

    // ack injected → 属主收收敛事件
    const injectedP = once(userWs, (m) => m.type === 'chat.event' && m.message?.inject_state === 'injected', 'resend-injected');
    agentWs.send(JSON.stringify({ type: 'task_inject_ack', task_id: task.public_id, message_id: mid, state: 'injected' }));
    await injectedP;
    userWs.close();
    agentWs.close();
  }, 20000);

  it('终态守卫：complete 后属主收 dropped 收敛事件（待注入作废）', async () => {
    const { userId, jwt } = await seedUser('inject-drop@b.co');
    const { p, agent, token } = stack(userId);
    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    const { session, task } = runningBound(userId, p.id, agent.id, 'drop-task');
    const info = db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status, inject_state, verdict_json) VALUES (?, 'user', 'message', ?, 'replied', 'confirm', ?)")
      .run(session.id, '未送达指令', JSON.stringify({ verdict: 'task_instruction', reason: 'r' }));
    const mid = Number(info.lastInsertRowid);
    expect(chatService.confirmChatInject(db, userId, session.id, mid, 'inject').ok).toBe(true);

    // agent 上报 complete → hub 终态收尾：queued → dropped 经 chat.event 下行
    const droppedP = once(userWs, (m) => m.type === 'chat.event' && m.session_id === session.id && m.message?.inject_state === 'dropped', 'dropped-event');
    agentWs.send(JSON.stringify({ type: 'complete', task_id: task.public_id, session_id: 'cli', result: '完成' }));
    const droppedEv = await droppedP;
    expect(droppedEv.message.id).toBe(mid);
    userWs.close();
    agentWs.close();
  }, 20000);
});

/* ---------- T-79 乙 执行中实时 diff：task_live_diff 上行 → 存储最新态 → task.live_diff 下行 ---------- */

describe('task_live_diff 实时 diff 通道（T-79 乙）', () => {
  const openUserWs = async (jwt: string): Promise<WSClient> => {
    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket as string;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => ws.once('open', r));
    return ws;
  };

  const runningTask = (userId: number, projectId: number, agentId: number, title: string) => {
    const t = mkTask(userId, projectId, title);
    db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(agentId, t.id);
    updateTaskStatus(db, t.id, userId, ['pending'], 'assigned');
    updateTaskStatus(db, t.id, userId, ['assigned'], 'running');
    return t;
  };

  const liveDiffRow = (taskId: number) =>
    db.prepare('SELECT live_diff, live_diff_truncated, live_diff_at FROM tasks WHERE id = ?').get(taskId) as {
      live_diff: string | null;
      live_diff_truncated: number | null;
      live_diff_at: string | null;
    };

  it('上行帧 → 覆盖式存 tasks.live_diff 全文 + 属主收 task.live_diff 清单下行（T-98 帧瘦身）；REST 任务行同源（断线重连兜底）', async () => {
    const { userId, jwt } = await seedUser('livediff-a@b.co');
    const { p, agent, token } = stack(userId);
    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    const task = runningTask(userId, p.id, agent.id, 'livediff-task');

    const diffV1 = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n+one';
    const frameP = once(userWs, (m) => m.type === 'task.live_diff' && Array.isArray(m.files), 'live-diff-1');
    agentWs.send(JSON.stringify({ type: 'task_live_diff', task_id: task.public_id, diff: diffV1, truncated: false }));
    const frame = await frameP;
    // 下行帧只带清单元数据（path/±行数），diff 全文不出 Hub（T-98）
    expect(frame).toMatchObject({
      type: 'task.live_diff',
      task_id: task.public_id,
      files: [{ path: 'src/a.ts', additions: 1, deletions: 0 }],
      truncated: false,
    });
    expect(typeof frame.updated_at).toBe('string');
    expect(frame.diff).toBeUndefined();
    let row = liveDiffRow(task.id);
    expect(row.live_diff).toBe(diffV1);
    expect(row.live_diff_truncated).toBe(0);

    // 「最新态」覆盖式更新（非事件流水）：第二次上行同列覆盖
    const diffV2 = `${diffV1}\ndiff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1,2 @@\n+two`;
    const frame2P = once(userWs, (m) => m.type === 'task.live_diff' && Array.isArray(m.files) && m.files.length === 2, 'live-diff-2');
    agentWs.send(JSON.stringify({ type: 'task_live_diff', task_id: task.public_id, diff: diffV2, truncated: true }));
    await frame2P;
    row = liveDiffRow(task.id);
    expect(row.live_diff).toBe(diffV2);
    expect(row.live_diff_truncated).toBe(1);

    // REST 任务行兜底（断线重连 load() 校准同源）：live_diff 全文剥离 → live_diff_files 清单下发（T-98）
    const rest = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}`, headers: { authorization: `Bearer ${jwt}` } });
    const restTask = rest.json().task as Record<string, unknown>;
    expect(restTask.live_diff).toBeNull();
    expect(restTask.live_diff_truncated).toBe(1);
    expect(restTask.live_diff_files).toEqual([
      { path: 'src/a.ts', additions: 1, deletions: 0 },
      { path: 'src/b.ts', additions: 1, deletions: 0 },
    ]);

    // 按需 diff 详情接口（T-98）：执行中回 live_diff 快照全文；他用户归属外 404
    const { jwt: jwtB } = await seedUser('livediff-b@b.co');
    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}/diff`, headers: { authorization: `Bearer ${jwt}` } });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual({ diff: diffV2, truncated: true, updated_at: expect.any(String) });
    const forbidden = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}/diff`, headers: { authorization: `Bearer ${jwtB}` } });
    expect(forbidden.statusCode).toBe(404);
    userWs.close();
    agentWs.close();
  }, 15000);

  it('终态守卫：complete 后迟到帧拒绝（快照已清，diff_snapshot 权威）', async () => {
    const { userId, jwt } = await seedUser('livediff-term@b.co');
    const { p, agent, token } = stack(userId);
    const userWs = await openUserWs(jwt);
    const agentWs = await connectAgent(token);
    agentWs.send(helloFrame(p.id));
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
    const task = runningTask(userId, p.id, agent.id, 'livediff-term-task');
    agentWs.send(JSON.stringify({ type: 'task_live_diff', task_id: task.public_id, diff: 'diff before done', truncated: false }));
    await once(userWs, (m) => m.type === 'task.live_diff', 'live-before-done');
    expect(liveDiffRow(task.id).live_diff).toBe('diff before done');

    // complete → 终态落 diff_snapshot + 清 live_diff
    agentWs.send(JSON.stringify({ type: 'complete', task_id: task.public_id, session_id: 'cli', result: '完成', diff: 'final diff' }));
    await once(userWs, (m) => m.type === 'task.status' && m.status === 'done', 'done-status');
    expect(liveDiffRow(task.id)).toMatchObject({ live_diff: null, live_diff_truncated: null, live_diff_at: null });

    // 迟到帧：不落库、不推帧（terminal_state 正常降级）
    const lateP = once(userWs, (m) => m.type === 'task.live_diff', 'late-frame', 500);
    agentWs.send(JSON.stringify({ type: 'task_live_diff', task_id: task.public_id, diff: 'late', truncated: false }));
    await expect(lateP).rejects.toThrow(/once timeout/);
    expect(liveDiffRow(task.id).live_diff).toBeNull();

    // 按需 diff 详情接口（T-98）：终态回 diff_snapshot 权威成果（truncated 恒 false）
    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}/diff`, headers: { authorization: `Bearer ${jwt}` } });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual({ diff: 'final diff', truncated: false, updated_at: expect.any(String) });
    userWs.close();
    agentWs.close();
  }, 15000);

  it('归属不符（他 agent 回传）→ reconcile_reject 不落库（IDOR）', async () => {
    const owner = await seedUser('livediff-owner@b.co');
    const { p, agent } = stack(owner.userId);
    const { task } = { task: runningTask(owner.userId, p.id, agent.id, 'livediff-idor') };
    const { userId: intruderId } = await seedUser('livediff-intruder@b.co');
    const { token: intruderToken, hash } = generateAgentToken();
    createAgent(hub.db, { user_id: intruderId, project_id: p.id, name: 'intruder-ld', token_hash: hash, key_mask: 'm', allowed_workdirs: ['/home/u'], max_concurrency: 1 });
    const intruderWs = await connectAgent(intruderToken);
    intruderWs.send(helloFrame(p.id));
    await once(intruderWs, (m) => m.type === 'hello_ok', 'hello_ok');
    const rejectP = once(intruderWs, (m) => m.type === 'reconcile_reject' && m.task_id === task.public_id, 'reject');
    intruderWs.send(JSON.stringify({ type: 'task_live_diff', task_id: task.public_id, diff: '越权', truncated: false }));
    await rejectP;
    expect(liveDiffRow(task.id).live_diff).toBeNull();
    intruderWs.close();
  }, 15000);
});
