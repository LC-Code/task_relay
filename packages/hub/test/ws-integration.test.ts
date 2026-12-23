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
