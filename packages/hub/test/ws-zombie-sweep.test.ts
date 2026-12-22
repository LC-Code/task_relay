/**
 * assigned 僵尸周期扫描（bugreport-assigned-zombie-stuck §6.1 根治补充）：
 * 对账扫描只在 agent 重连（hello）时触发；周期扫描搭载看门狗 tick，保证
 * 「宽限期后自动恢复」不依赖重连——hub 重启落在派发窗口内、agent 宽限期内
 * 重连的场景也能在宽限到期时自动回队重派，并发槽不被永久独占。
 * 注：本文件用极小宽限期（40ms）+ 快看门狗（80ms）注入使扫描可观测；
 *     生产默认 120s（LIMITS.GRACE_S 同量级）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket as WSClient } from 'ws';
import { WebSocket } from 'ws';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { generateAgentToken } from '../src/auth/tokens.js';
import {
  assignTask,
  createAgent,
  createProject,
  createTask,
  createUser,
  openDatabase,
  type HubDb,
} from '../src/db/index.js';

const SECRET = 'sweep-secret-integration-secret-1';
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

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-sweep-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  db = hub.db;
  app = await buildApp({
    db: hub.db,
    jwtSecret: SECRET,
    // 宽限(500ms) ≫ tick(80ms)：重派后的任务（assigned_at 刷新）在断言窗口内不会被再次扫描
    // （生产 120s ≫ 15s 同构；若宽限 < tick，重派任务每 tick 都被再处置直至耗尽——装置伪影非产品行为）
    gateway: { watchdogIntervalMs: 80, assignGraceMs: 500 },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
});

/** 独立 user/project/agent（用例间派发互扰隔离） */
async function freshAgent(email: string) {
  const u = createUser(db, { email, password_hash: 'h', name: 'n', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/home/u/proj', base_branch: 'main' });
  const { token, hash } = generateAgentToken();
  const ag = createAgent(db, { user_id: u.id, project_id: p.id, name: 'a', token_hash: hash, key_mask: 'm', allowed_workdirs: ['/home/u'], max_concurrency: 1 });
  return { userId: u.id, proj: p, agent: ag, token };
}

const connectAgent = async (token: string): Promise<WSClient> => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise((r) => ws.once('open', r));
  return ws;
};

const helloFrame = (projectId: number): string =>
  JSON.stringify({
    type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: projectId,
    allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [],
  });

/** 种子「派发后从未 started」任务：assigned_at 距今 ageMs（负值=未来=宽限期内），attempts=已回队次数 */
function seedAssigned(userId: number, projectId: number, agentId: number, title: string, ageMs: number, attempts = 0) {
  const t = createTask(db, { user_id: userId, project_id: projectId, title, description: 'd', priority: 'medium', permission_mode: null, timeout_s: 600, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
  assignTask(db, t.id, userId, agentId); // agent_id + assigned_at=now + status=assigned
  db.prepare('UPDATE tasks SET assigned_at = ?, requeue_attempts = ? WHERE id = ?').run(
    new Date(Date.now() - ageMs).toISOString(),
    attempts,
    t.id,
  );
  return t;
}

const rowOf = (id: number) =>
  db.prepare('SELECT status, requeue_attempts, error FROM tasks WHERE id = ?').get(id) as {
    status: string; requeue_attempts: number; error: string | null;
  };

/** 清理用例残留：assigned 任务置 cancelled（终态）——防止 80ms tick × 40ms 宽限下
 *  残留任务被后续用例的扫描 tick 反复处置，干扰跨用例断言 */
const cancelLeftovers = (agentId: number): void => {
  db.prepare("UPDATE tasks SET status = 'cancelled' WHERE agent_id = ? AND status = 'assigned'").run(agentId);
};

describe('assigned 僵尸周期扫描（看门狗 tick 搭载，不依赖重连）', () => {
  it('宽限到期 → 自动回队 + 立即重派（无新 hello）+ 审计留痕', async () => {
    const { userId, proj, agent, token } = await freshAgent('sweep-a@b.co');
    const ws = await connectAgent(token);
    ws.send(helloFrame(proj.id));
    await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
    // 收集器先于种子挂好：扫描 tick 的回队重派 assign 帧不漏采
    const frames: Array<Record<string, unknown>> = [];
    ws.on('message', (raw: Buffer) => {
      frames.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });
    const t = seedAssigned(userId, proj.id, agent.id, 'sweep-zombie', 10_000); // 宽限 500ms，已超
    // 确定性等待：扫描 tick 回队 → dispatchForAgent 重派 assign 帧到达即断言（不用固定睡眠赌时序）
    const redispatchP = once(ws, (m) => m.type === 'assign' && m.task_id === t.public_id, 'sweep-redispatch');
    await redispatchP;

    const row = rowOf(t.id);
    expect(row.status, '回队后立即重派（槽位不永久独占）').toBe('assigned');
    expect(row.requeue_attempts).toBe(1);
    expect(frames.some((f) => f.type === 'assign' && f.task_id === t.public_id), '重派 assign 帧入收集器').toBe(true);
    const audit = db
      .prepare("SELECT * FROM audit_logs WHERE action = 'task_zombie_requeue' AND target = ?")
      .get(t.public_id) as { actor_type: string } | undefined;
    expect(audit, '处置路径写审计').toMatchObject({ actor_type: 'system' });
    cancelLeftovers(agent.id); // 残留 assigned 置终态，防干扰后续用例的扫描 tick
    ws.close();
  }, 15000);

  it('限次已尽 → failed 浮出（error+通知+审计，防无限循环）', async () => {
    const { userId, proj, agent, token } = await freshAgent('sweep-b@b.co');
    const ws = await connectAgent(token);
    ws.send(helloFrame(proj.id));
    await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
    const t = seedAssigned(userId, proj.id, agent.id, 'sweep-exhausted', 10_000, 2); // attempts=2 ≥ 上限
    await new Promise((r) => setTimeout(r, 600));

    const row = rowOf(t.id);
    expect(row.status).toBe('failed');
    expect(row.error).toContain('派发僵尸');
    const notif = db
      .prepare("SELECT * FROM notifications WHERE task_id = ? AND type = 'task_failed'")
      .get(t.id) as { user_id: number } | undefined;
    expect(notif, 'task_failed 通知浮出属主').toMatchObject({ user_id: userId });
    const audit = db
      .prepare("SELECT * FROM audit_logs WHERE action = 'task_zombie_fail' AND target = ?")
      .get(t.public_id) as { actor_type: string } | undefined;
    expect(audit, '处置路径写审计').toMatchObject({ actor_type: 'system' });
    ws.close();
  }, 15000);

  it('宽限期保护：宽限期内（assigned_at 在未来=刚派发）→ 扫描不动作', async () => {
    const { userId, proj, agent, token } = await freshAgent('sweep-c@b.co');
    const ws = await connectAgent(token);
    ws.send(helloFrame(proj.id));
    await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
    const t = seedAssigned(userId, proj.id, agent.id, 'sweep-fresh', -5_000); // 未来 5s=宽限期内
    await new Promise((r) => setTimeout(r, 600));

    const row = rowOf(t.id);
    expect(row.status).toBe('assigned');
    expect(row.requeue_attempts).toBe(0);
    const audits = db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('task_zombie_requeue','task_zombie_fail') AND target = ?")
      .get(t.public_id) as { n: number };
    expect(audits.n, '宽限期内无处置审计').toBe(0);
    ws.close();
  }, 15000);
});