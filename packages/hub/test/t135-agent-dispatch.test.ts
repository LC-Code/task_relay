/**
 * T-135 集成测试：任务/会话创建指定 Agent + 离线兜底语义（buildApp + app.inject + 临时 SQLite）。
 *  - 归属校验：指定非本项目/他人 Agent → 404 not_found（不落库不派发）；
 *  - 会话派发优先指定/绑定 Agent；离线回退任一在线并更新 chat_sessions.agent_id；
 *  - 任务指定 Agent 离线排队等待上线（dispatchNext 不回落其他 Agent）；
 *  - 列表 DTO 携 agent_id/agent_name；预览净化 markdown 符号。
 * wsHub.agentConnected/agentSend 经模块单例桩接（chat-rest.test.ts 既定注入点）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAgent, createProject, openDatabase, updateAgentHeartbeat, type HubDb } from '../src/db/index.js';
import * as taskService from '../src/services/task-service.js';
import { wsHub } from '../src/ws/gateway.js';

const SECRET = 't135-secret-t135-secret-t135-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let dbDir: string;

/** agentSend 捕获的 (agentId, frame) 对（派发目标断言用） */
const sentFrames: Array<{ agentId: number; frame: Record<string, unknown> }> = [];
const origAgentSend = wsHub.agentSend;
const origAgentConnected = wsHub.agentConnected;
/** 连接存活的 agent id 集（桩 agentConnected 的真值源；测试内按需增删） */
let connected: Set<number>;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-t135-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.listen({ port: 0, host: '127.0.0.1' });
  connected = new Set();
  wsHub.agentConnected = (agentId: number) => connected.has(agentId);
  wsHub.agentSend = (agentId: number, frame: Record<string, unknown>) => {
    sentFrames.push({ agentId, frame });
  };
});

afterAll(async () => {
  wsHub.agentSend = origAgentSend;
  wsHub.agentConnected = origAgentConnected;
  await app.close();
  hub.close();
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

let tokA: string;
let idA: number;
/** 项目 P1：agent1/agent2 在线、agent3 离线 */
let proj1: { id: number };
let agent1: { id: number };
let agent2: { id: number };
let agent3: { id: number };
/** 项目 P2（同用户）：agent4 在线——跨项目指定校验用 */
let proj2: { id: number };
let agent4: { id: number };

beforeAll(async () => {
  tokA = await login('t135-a@tp.test');
  idA = (hub.db.prepare("SELECT id FROM users WHERE email = 't135-a@tp.test'").get() as { id: number }).id;
  proj1 = createProject(hub.db, { user_id: idA, name: 'p1', repo_path: '/home/a/p1', base_branch: 'main' });
  agent1 = createAgent(hub.db, { user_id: idA, project_id: proj1.id, name: 'agent1', token_hash: 'h1', key_mask: 'm', allowed_workdirs: '/home/a', max_concurrency: 4 });
  agent2 = createAgent(hub.db, { user_id: idA, project_id: proj1.id, name: 'agent2', token_hash: 'h2', key_mask: 'm', allowed_workdirs: '/home/a', max_concurrency: 4 });
  agent3 = createAgent(hub.db, { user_id: idA, project_id: proj1.id, name: 'agent3', token_hash: 'h3', key_mask: 'm', allowed_workdirs: '/home/a', max_concurrency: 4 });
  proj2 = createProject(hub.db, { user_id: idA, name: 'p2', repo_path: '/home/a/p2', base_branch: 'main' });
  agent4 = createAgent(hub.db, { user_id: idA, project_id: proj2.id, name: 'agent4', token_hash: 'h4', key_mask: 'm', allowed_workdirs: '/home/a', max_concurrency: 4 });
  const now = new Date().toISOString();
  updateAgentHeartbeat(hub.db, agent1.id, { status: 'online', last_seen_at: now });
  updateAgentHeartbeat(hub.db, agent2.id, { status: 'online', last_seen_at: now });
  updateAgentHeartbeat(hub.db, agent3.id, { status: 'offline', last_seen_at: now });
  updateAgentHeartbeat(hub.db, agent4.id, { status: 'online', last_seen_at: now });
  connected = new Set([agent1.id, agent2.id, agent4.id]);
});

const sessionRow = (id: number): { agent_id: number | null } =>
  hub.db.prepare('SELECT agent_id FROM chat_sessions WHERE id = ?').get(id) as { agent_id: number | null };

/** 消解会话全部 pending 回合（首条消息派发后未应答会阻塞下一回合 turn_in_progress） */
function settlePending(sid: number): void {
  hub.db.prepare("UPDATE chat_messages SET status = 'replied' WHERE chat_session_id = ? AND status = 'pending'").run(sid);
}

describe('会话创建指定 Agent（T-135）', () => {
  it('指定在线+连接存活 Agent → 201 且绑定落库、派发该 Agent', async () => {
    sentFrames.length = 0;
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, agent_id: agent2.id, first_message: { content: '指定 agent2 沟通' } },
    });
    expect(r.statusCode).toBe(201);
    const sid = (r.json().session as { id: number }).id;
    expect(sessionRow(sid).agent_id).toBe(agent2.id);
    const frame = sentFrames.find((f) => f.frame.type === 'chat_assign');
    expect(frame?.agentId).toBe(agent2.id);
  });

  it('指定离线 Agent → 回退任一在线 Agent 并更新绑定（不 409）', async () => {
    sentFrames.length = 0;
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, agent_id: agent3.id, first_message: { content: '指定离线 agent3 沟通' } },
    });
    expect(r.statusCode).toBe(201);
    const sid = (r.json().session as { id: number }).id;
    // 回退序 = id 升序首个连接存活者（agent1）；绑定=实际派发 Agent
    expect(sessionRow(sid).agent_id).toBe(agent1.id);
    expect(sentFrames.find((f) => f.frame.type === 'chat_assign')?.agentId).toBe(agent1.id);
  });

  it('指定跨项目/不存在 Agent → 404 not_found 且不落库不派发', async () => {
    sentFrames.length = 0;
    const cross = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, agent_id: agent4.id, first_message: { content: '跨项目指定' } },
    });
    expect(cross.statusCode).toBe(404);
    expect(cross.json()).toEqual({ error: 'not_found' });
    const ghost = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, agent_id: 999999, first_message: { content: '不存在 Agent' } },
    });
    expect(ghost.statusCode).toBe(404);
    expect(sentFrames.filter((f) => f.frame.type === 'chat_assign')).toEqual([]);
    // 两次 404 请求零新增会话行（不落库）
    const before = (hub.db.prepare('SELECT COUNT(*) AS n FROM chat_sessions').get() as { n: number }).n;
    const extra = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, agent_id: 999999, first_message: { content: '再验零新增' } },
    });
    expect(extra.statusCode).toBe(404);
    const after = (hub.db.prepare('SELECT COUNT(*) AS n FROM chat_sessions').get() as { n: number }).n;
    expect(after).toBe(before);
  });

  it('缺省 agent_id → 系统自选（首个在线连接存活者），行为与现状一致', async () => {
    sentFrames.length = 0;
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, first_message: { content: '不指定 Agent' } },
    });
    expect(r.statusCode).toBe(201);
    const sid = (r.json().session as { id: number }).id;
    expect(sessionRow(sid).agent_id).toBe(agent1.id);
  });
});

describe('会话回合派发优先绑定 + 离线回退更新绑定（T-135）', () => {
  it('绑定 Agent 离线后发消息 → 回退在线 Agent 且 chat_sessions.agent_id 更新', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, agent_id: agent2.id, first_message: { content: '绑定 agent2' } },
    });
    expect(r.statusCode).toBe(201);
    const sid = (r.json().session as { id: number }).id;
    expect(sessionRow(sid).agent_id).toBe(agent2.id);
    // agent2 断连（模拟离线兜底场景）→ 发消息回退 agent1 并更新绑定
    connected.delete(agent2.id);
    settlePending(sid); // 首条回合应答消解，否则 turn_in_progress
    sentFrames.length = 0;
    const m = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: '续聊' } });
    expect(m.statusCode).toBe(201);
    expect(sessionRow(sid).agent_id).toBe(agent1.id);
    expect(sentFrames.find((f) => f.frame.type === 'chat_assign')?.agentId).toBe(agent1.id);
    connected.add(agent2.id);
  });

  it('绑定 Agent 在线 → 续聊仍派发绑定 Agent（优先不回落）', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, agent_id: agent2.id, first_message: { content: '绑定 agent2 续聊' } },
    });
    const sid = (r.json().session as { id: number }).id;
    settlePending(sid); // 首条回合应答消解，否则 turn_in_progress
    sentFrames.length = 0;
    const m = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: '再续' } });
    expect(m.statusCode).toBe(201);
    expect(sentFrames.find((f) => f.frame.type === 'chat_assign')?.agentId).toBe(agent2.id);
    expect(sessionRow(sid).agent_id).toBe(agent2.id);
  });
});

describe('列表 DTO agent 字段与预览净化（T-135）', () => {
  it('列表行携 agent_id/agent_name；绑定会话 agent_name 为 Agent 名', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/chat/sessions', headers: auth(tokA) });
    const sessions = r.json().sessions as Array<Record<string, unknown>>;
    // 形状断言：键集存在（旧 hub 容错默认 null 不炸 web）
    for (const s of sessions) {
      expect(s).toHaveProperty('agent_id');
      expect(s).toHaveProperty('agent_name');
    }
    // 绑定会话：agent_name = 对应 Agent 名（agent2 绑定的会话在）
    const bound = sessions.find((s) => s.agent_id === agent2.id);
    expect(bound).toBeDefined();
    expect(bound?.agent_name).toBe('agent2');
  });

  it('预览净化 markdown 符号（**/列表项符不露出）', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: proj1.id, first_message: { content: '**任务:** 收口方案\n- 列表项一\n`代码` 与 [链接](http://x)' } },
    });
    const sid = (r.json().session as { id: number }).id;
    const list = await app.inject({ method: 'GET', url: '/api/chat/sessions', headers: auth(tokA) });
    const row = (list.json().sessions as Array<Record<string, unknown>>).find((s) => s.id === sid);
    const preview = row?.preview as string;
    expect(preview).not.toContain('*');
    expect(preview).not.toContain('`');
    expect(preview).not.toContain('[');
    expect(preview).toContain('任务: 收口方案');
    expect(preview).toContain('列表项一');
    expect(preview).toContain('代码');
    expect(preview).toContain('链接');
  });
});

describe('任务创建指定 Agent 与排队语义（T-135）', () => {
  it('指定在线 Agent 创建 → tasks.agent_id 落库；其他在线 Agent 不领（不回落）', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(tokA),
      payload: { project_id: proj1.id, title: '指定 agent1 的任务', agent_id: agent1.id },
    });
    expect(r.statusCode).toBe(201);
    const publicId = (r.json().task as { public_id: string }).public_id;
    const taskRow = hub.db.prepare('SELECT agent_id, status FROM tasks WHERE public_id = ?').get(publicId) as { agent_id: number | null; status: string };
    expect(taskRow.agent_id).toBe(agent1.id);
    expect(taskRow.status).toBe('pending');
    // 未指定任务的 Agent 派发不领取指定任务（排队等其上线）
    const viaOther = taskService.dispatchNext(hub.db, agent2.id);
    expect(viaOther?.task_id).not.toBe(publicId);
    // 指定 Agent 上线派发即领取
    const viaOwn = taskService.dispatchNext(hub.db, agent1.id);
    expect(viaOwn?.task_id).toBe(publicId);
  });

  it('指定离线 Agent 创建 → 排队不回落；该 Agent 派发时领取', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(tokA),
      payload: { project_id: proj1.id, title: '指定离线 agent3 的任务', agent_id: agent3.id },
    });
    expect(r.statusCode).toBe(201);
    const publicId = (r.json().task as { public_id: string }).public_id;
    // agent3 离线：其他在线 Agent（agent1/agent2）派发均不领取
    expect(taskService.dispatchNext(hub.db, agent1.id)?.task_id).not.toBe(publicId);
    expect(taskService.dispatchNext(hub.db, agent2.id)?.task_id).not.toBe(publicId);
    // agent3 自身派发领取（排队等其上线语义）
    expect(taskService.dispatchNext(hub.db, agent3.id)?.task_id).toBe(publicId);
  });

  it('指定跨项目 Agent 创建任务 → 404 not_found 不落库', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(tokA),
      payload: { project_id: proj1.id, title: '跨项目指定', agent_id: agent4.id },
    });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: 'not_found' });
    const count = (hub.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE title = '跨项目指定'").get() as { n: number }).n;
    expect(count).toBe(0);
  });

  it('缺省 agent_id → 系统自选：任一在线 Agent 可领', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(tokA),
      payload: { project_id: proj1.id, title: '不指定 Agent 的任务' },
    });
    expect(r.statusCode).toBe(201);
    const publicId = (r.json().task as { public_id: string }).public_id;
    const viaAny = taskService.dispatchNext(hub.db, agent2.id);
    expect(viaAny?.task_id).toBe(publicId);
  });
});