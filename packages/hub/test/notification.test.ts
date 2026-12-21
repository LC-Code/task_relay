/**
 * 系统通知模块（通知中心）：任务关键状态事件（done/failed/waiting_confirm）落 notifications 表，
 * REST 端点列表/已读/全部已读（IDOR：非属主一律 404）。
 * 实时性约束：用户 WS 推送事件钉死 7 个（doc-alignment 漂移锁）→ 不新增推送帧，
 * Web 端由既有 task.status / task.message 帧驱动 REST 校准刷新（web 侧测试覆盖）。
 * 不变量：状态机零改动；通知创建与状态迁移同路径原子发生（task-service / gateway question）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { WebSocket as WSClient } from 'ws';
import { WebSocket } from 'ws';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { generateAgentToken } from '../src/auth/tokens.js';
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
import { insertMessage, insertNotification } from '../src/db/repositories.js';
import * as taskService from '../src/services/task-service.js';

const SECRET = 'notification-secret-notification-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dataDir: string;
let dbDir: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-notify-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-notify-'));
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

async function login(email: string, password = 'longenough1'): Promise<{ token: string; userId: number }> {
  let row = hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number } | undefined;
  if (!row) {
    const created = createUser(hub.db, {
      email,
      password_hash: hashPassword(password),
      name: 'n',
      role: 'user',
      status: 'active',
    });
    row = { id: created.id };
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return { token: r.json().token as string, userId: row.id };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** 种子：项目 + 任务（可选直接置状态） */
function seedTask(userId: number, title: string, status?: string): { projectId: number; taskId: number; publicId: string } {
  const project = createProject(hub.db, { user_id: userId, name: `p-${title}`, repo_path: '/w', base_branch: 'm' });
  const task = createTask(hub.db, {
    user_id: userId,
    project_id: project.id,
    title,
    description: null,
    priority: 'medium',
    permission_mode: null,
    timeout_s: null,
    max_budget_usd: null,
    auto_commit_push: 1,
    followup_of: null,
    parent_source: null,
  });
  if (status) updateTaskStatus(hub.db, task.id, userId, ['pending'], status);
  return { projectId: project.id, taskId: task.id, publicId: task.public_id };
}

interface NotificationDto {
  id: number;
  type: string;
  task_public_id: string | null;
  task_title: string | null;
  body: string | null;
  read_at: string | null;
  created_at: string;
}

async function getNotifications(token: string, query = ''): Promise<{ notifications: NotificationDto[]; unread_count: number }> {
  const res = await app.inject({ method: 'GET', url: `/api/notifications${query}`, headers: auth(token) });
  expect(res.statusCode).toBe(200);
  return res.json() as { notifications: NotificationDto[]; unread_count: number };
}

describe('系统通知 · REST 端点', () => {
  it('未认证 → 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/notifications' });
    expect(res.statusCode).toBe(401);
  });

  it('空列表 → { notifications: [], unread_count: 0 }', async () => {
    const { token } = await login('nt-empty@b.co');
    expect(await getNotifications(token)).toEqual({ notifications: [], unread_count: 0 });
  });

  it('列表 DTO：LEFT JOIN 任务导航字段；新→旧排序；limit 生效；unread_count 只计未读', async () => {
    const { token, userId } = await login('nt-list@b.co');
    const s = seedTask(userId, '列表任务');
    const n1 = insertNotification(hub.db, { user_id: userId, task_id: s.taskId, type: 'task_done', body: '第一件' });
    const n2 = insertNotification(hub.db, { user_id: userId, task_id: s.taskId, type: 'task_waiting_confirm', body: '第二件' });
    const n3 = insertNotification(hub.db, { user_id: userId, task_id: s.taskId, type: 'task_failed', body: null });
    hub.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ?').run(new Date().toISOString(), n3.id);

    const full = await getNotifications(token);
    expect(full.unread_count).toBe(2);
    expect(full.notifications.map((n) => n.id)).toEqual([n3.id, n2.id, n1.id]);
    const mid = full.notifications[1];
    expect(mid).toMatchObject({ type: 'task_waiting_confirm', body: '第二件', task_public_id: s.publicId, task_title: '列表任务', read_at: null });
    expect(mid?.created_at).toBeTruthy();

    const limited = await getNotifications(token, '?limit=1');
    expect(limited.notifications).toHaveLength(1);
    expect(limited.notifications[0]?.id).toBe(n3.id);
    expect(limited.unread_count).toBe(2); // unread_count 不受 limit 影响
  });

  it('单条已读：POST /:id/read → ok；read_at 置位；幂等重复已读仍 ok', async () => {
    const { token, userId } = await login('nt-read@b.co');
    const s = seedTask(userId, '已读任务');
    const n = insertNotification(hub.db, { user_id: userId, task_id: s.taskId, type: 'task_done', body: 'x' });

    const res = await app.inject({ method: 'POST', url: `/api/notifications/${n.id}/read`, headers: auth(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const list = await getNotifications(token);
    expect(list.unread_count).toBe(0);
    expect(list.notifications[0]?.read_at).not.toBeNull();

    const again = await app.inject({ method: 'POST', url: `/api/notifications/${n.id}/read`, headers: auth(token) });
    expect(again.statusCode).toBe(200);
  });

  it('IDOR：他人通知/不存在/非法 id → 一律 404', async () => {
    const a = await login('nt-idor-a@b.co');
    const b = await login('nt-idor-b@b.co');
    const s = seedTask(a.userId, 'A 的任务');
    const n = insertNotification(hub.db, { user_id: a.userId, task_id: s.taskId, type: 'task_done', body: 'x' });

    for (const url of [
      `/api/notifications/${n.id}/read`,
      `/api/notifications/999999/read`,
      `/api/notifications/abc/read`,
      `/api/notifications/0/read`,
    ]) {
      const res = await app.inject({ method: 'POST', url, headers: auth(b.token) });
      expect(res.statusCode, url).toBe(404);
      expect(res.json().error).toBe('not_found');
    }
    // A 自己仍可读
    const okRes = await app.inject({ method: 'POST', url: `/api/notifications/${n.id}/read`, headers: auth(a.token) });
    expect(okRes.statusCode).toBe(200);
    // 列表隔离：B 看不到 A 的通知
    expect((await getNotifications(b.token)).notifications).toHaveLength(0);
  });

  it('全部已读：POST /read-all → updated 计数；全部置读', async () => {
    const { token, userId } = await login('nt-all@b.co');
    const s = seedTask(userId, '全部已读任务');
    insertNotification(hub.db, { user_id: userId, task_id: s.taskId, type: 'task_done', body: '1' });
    insertNotification(hub.db, { user_id: userId, task_id: s.taskId, type: 'task_failed', body: '2' });

    const res = await app.inject({ method: 'POST', url: '/api/notifications/read-all', headers: auth(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, updated: 2 });
    expect((await getNotifications(token)).unread_count).toBe(0);

    // 幂等：再按一次 updated=0
    const again = await app.inject({ method: 'POST', url: '/api/notifications/read-all', headers: auth(token) });
    expect(again.json()).toEqual({ ok: true, updated: 0 });
  });
});

describe('系统通知 · 状态迁移驱动创建', () => {
  it('handleComplete → task_done 通知（body=结果摘录）；超长结果截断至 500', async () => {
    const { userId } = await login('nt-done@b.co');
    const s = seedTask(userId, '完成通知任务', 'running');
    const res = taskService.handleComplete(hub.db, s.publicId, { session_id: 'sid', result: 'y'.repeat(600) });
    expect(res.ok).toBe(true);
    const row = hub.db.prepare("SELECT type, body FROM notifications WHERE task_id = ?").get(s.taskId) as { type: string; body: string };
    expect(row.type).toBe('task_done');
    expect(row.body).toHaveLength(500);
  });

  it('handleFail → task_failed 通知（body=reason[:detail]）', async () => {
    const { userId } = await login('nt-fail@b.co');
    const s = seedTask(userId, '失败通知任务', 'running');
    const res = taskService.handleFail(hub.db, s.publicId, 'timeout', '执行超时');
    expect(res.ok).toBe(true);
    const row = hub.db
      .prepare("SELECT type, body FROM notifications WHERE task_id = ?")
      .get(s.taskId) as { type: string; body: string };
    expect(row).toMatchObject({ type: 'task_failed', body: 'timeout: 执行超时' });
  });

  it('answerQuestion → 该任务 task_waiting_confirm 未读通知自动置读（问题已答复）', async () => {
    const { userId } = await login('nt-answer@b.co');
    const s = seedTask(userId, '待确认任务', 'waiting_confirm');
    const msg = insertMessage(hub.db, {
      task_id: s.taskId,
      author_type: 'agent',
      author_id: null,
      kind: 'question',
      content: '选哪个方案？',
      options: ['A', 'B'],
      meta: null,
    });
    insertNotification(hub.db, { user_id: userId, task_id: s.taskId, type: 'task_waiting_confirm', body: '选哪个方案？' });

    const res = taskService.answerQuestion(hub.db, s.publicId, userId, msg.id);
    expect(res.ok).toBe(true);
    const row = hub.db
      .prepare("SELECT read_at FROM notifications WHERE task_id = ? AND type = 'task_waiting_confirm'")
      .get(s.taskId) as { read_at: string | null };
    expect(row.read_at).not.toBeNull();
  });

  it('WS question 帧 → task_waiting_confirm 通知落库（gateway 内联路径）', async () => {
    const { token: jwt, userId } = await login('nt-ws@b.co');
    const project = createProject(hub.db, { user_id: userId, name: 'p-nt-ws', repo_path: '/home/u/proj', base_branch: 'main' });
    const { token: agentToken, hash: agentHash, mask: agentMask } = generateAgentToken();
    createAgent(hub.db, {
      user_id: userId,
      project_id: project.id,
      name: 'a-nt-ws',
      token_hash: agentHash,
      key_mask: agentMask,
      allowed_workdirs: ['/home/u'],
      max_concurrency: 1,
    });
    const task = createTask(hub.db, {
      user_id: userId,
      project_id: project.id,
      title: 'WS 提问任务',
      description: null,
      priority: 'medium',
      permission_mode: null,
      timeout_s: null,
      max_budget_usd: null,
      auto_commit_push: 1,
      followup_of: null,
      parent_source: null,
    });

    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: auth(jwt) })).json().ticket as string;
    const userWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => userWs.once('open', r));
    const agentWs = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${agentToken}` } });
    await new Promise((r) => agentWs.once('open', r));
    const assignP = once(agentWs, (m) => m.type === 'assign', 'agent-assign');
    agentWs.send(JSON.stringify({
      type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: project.id,
      allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [],
    }));
    await assignP;
    agentWs.send(JSON.stringify({ type: 'started', task_id: task.public_id, session_id: 'sid-nt' }));
    await once(userWs, (m) => m.type === 'task.status' && m.status === 'running', 'running');
    agentWs.send(JSON.stringify({ type: 'question', task_id: task.public_id, content: '需要用户裁定：A 还是 B？', options: ['A', 'B'] }));
    await once(userWs, (m) => m.type === 'task.status' && m.status === 'waiting_confirm', 'waiting');

    const list = await getNotifications(jwt);
    const n = list.notifications.find((x) => x.task_public_id === task.public_id);
    expect(n).toBeDefined();
    expect(n).toMatchObject({ type: 'task_waiting_confirm', body: '需要用户裁定：A 还是 B？', read_at: null });
    expect(list.unread_count).toBeGreaterThanOrEqual(1);

    userWs.close();
    agentWs.close();
  });
});