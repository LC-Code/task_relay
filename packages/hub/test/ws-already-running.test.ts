/**
 * T-114 任务①：ignored{already_running} 拒收回退兜底。
 * 此前 hub 对 Agent 拒收（workdir 锁占用/升级 drain 门禁）只记日志不回退——任务卡 assigned
 * 静默独占并发名额，要等 120s 宽限的僵尸扫描才收敛。修复：拒收即回退 pending 释放名额
 * （处置与僵尸兜底同路径 disposeAssignedZombie：requeue_attempts 计数防无限循环，限尽 failed）。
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

const SECRET = 'already-running-secret-integration-1';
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
  dbDir = mkdtempSync(join(tmpdir(), 'tr-already-'));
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

/** 种子 assigned 任务（agent 已领、未 started——拒收帧的合法前置态） */
function seedAssigned(userId: number, projectId: number, agentId: number, title: string, attempts = 0) {
  const t = createTask(db, { user_id: userId, project_id: projectId, title, description: 'd', priority: 'medium', permission_mode: null, timeout_s: 600, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
  assignTask(db, t.id, userId, agentId);
  db.prepare('UPDATE tasks SET requeue_attempts = ? WHERE id = ?').run(attempts, t.id);
  return t;
}

const rowOf = (id: number) =>
  db.prepare('SELECT status, requeue_attempts, error, agent_id FROM tasks WHERE id = ?').get(id) as {
    status: string; requeue_attempts: number; error: string | null; agent_id: number | null;
  };

describe('ignored{already_running} 拒收回退兜底（T-114 任务①）', () => {
  it('assigned 任务被拒 → 回退 pending 释放名额 + 计数 + 审计（agent_id 保留作派发审计）', async () => {
    const { userId, proj, agent, token } = await freshAgent('ar-a@b.co');
    const ws = await connectAgent(token);
    ws.send(helloFrame(proj.id));
    await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
    const t = seedAssigned(userId, proj.id, agent.id, 'ar-requeue');

    ws.send(JSON.stringify({ type: 'ignored', task_id: t.public_id, reason: 'already_running' }));
    await new Promise((r) => setTimeout(r, 300));

    const row = rowOf(t.id);
    expect(row.status, '拒收即回队（不等 120s 僵尸宽限）').toBe('pending');
    expect(row.requeue_attempts).toBe(1);
    expect(row.agent_id, 'agent_id 保留（与僵尸回队同语义：派发审计依据）').toBe(agent.id);
    const audit = db
      .prepare("SELECT * FROM audit_logs WHERE action = 'task_zombie_requeue' AND target = ?")
      .get(t.public_id) as { actor_type: string } | undefined;
    expect(audit, '处置路径写审计').toMatchObject({ actor_type: 'system' });
    ws.close();
  }, 15000);

  it('回队次数限尽（≥ ZOMBIE_REQUEUE_MAX）→ failed 浮出（error 标注拒收语义 + 通知）', async () => {
    const { userId, proj, agent, token } = await freshAgent('ar-b@b.co');
    const ws = await connectAgent(token);
    ws.send(helloFrame(proj.id));
    await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
    const t = seedAssigned(userId, proj.id, agent.id, 'ar-exhausted', 2); // attempts=2 ≥ 缺省上限

    ws.send(JSON.stringify({ type: 'ignored', task_id: t.public_id, reason: 'already_running' }));
    await new Promise((r) => setTimeout(r, 300));

    const row = rowOf(t.id);
    expect(row.status).toBe('failed');
    expect(row.error).toContain('派发被拒');
    const notif = db
      .prepare("SELECT * FROM notifications WHERE task_id = ? AND type = 'task_failed'")
      .get(t.id) as { user_id: number } | undefined;
    expect(notif, 'task_failed 通知浮出属主').toMatchObject({ user_id: userId });
    ws.close();
  }, 15000);

  it('非 assigned 态拒收帧不动作（running/pending 守卫——unknown_task 路径归 running 分支）', async () => {
    const { userId, proj, agent, token } = await freshAgent('ar-c@b.co');
    const ws = await connectAgent(token);
    ws.send(helloFrame(proj.id));
    await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
    // 种子 pending（未派发）任务：already_running 拒收帧不应把它推去任何状态
    const t = createTask(db, { user_id: userId, project_id: proj.id, title: 'ar-pending', description: 'd', priority: 'medium', permission_mode: null, timeout_s: 600, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(t.id);

    ws.send(JSON.stringify({ type: 'ignored', task_id: t.public_id, reason: 'already_running' }));
    await new Promise((r) => setTimeout(r, 300));

    const row = rowOf(t.id);
    expect(row.status, 'running 态拒收帧不动作（unknown_task 分支只管 running，already_running 只管 assigned）').toBe('running');
    expect(row.requeue_attempts).toBe(0);
    ws.close();
  }, 15000);
});