/**
 * T-80 接续复活（converted 会话接续任务）集成测试：
 * 服务层 reviveChatSessionWithFirstMessageForUser（converted→active+首条原子派发；closed/active
 * 拒绝；回合/上限守卫）、createTaskForUser 接续场景四校验放宽（converted 放行 + 复活绑定原子，
 * closed/被占用拒绝、非接续仍拒绝）、绑定链 chatSessionTaskChain（followup_of 串接/悬空根/
 * 多代链）与 REST 面 POST /api/chat/sessions/:id/revive。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CHAT_MESSAGE_CAP } from '@taskrelay/shared';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAgent, createProject, createTask, openDatabase, updateAgentHeartbeat, updateTaskStatus, type HubDb } from '../src/db/index.js';
import * as chatService from '../src/services/chat-service.js';
import { buildAssignPrompt, createTaskForUser } from '../src/services/task-service.js';
import { wsHub } from '../src/ws/gateway.js';

const SECRET = 'revive-secret-revive-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dbDir: string;

const origAgentSend = wsHub.agentSend;
const origAgentConnected = wsHub.agentConnected;
const origPushUser = wsHub.pushUser;
/** 记录 chat_assign 派发帧（复活路径断言 resume/首条 prompt 用） */
let sentFrames: Array<Record<string, unknown>> = [];
/** 记录属主实时推送帧（T-133 复活收敛断言 chat.event 帧用） */
let userPushes: Array<{ userId: number; event: Record<string, unknown> }> = [];

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-revive-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  wsHub.agentConnected = () => true;
  wsHub.agentSend = (_agentId: number, frame: Record<string, unknown>) => {
    sentFrames.push(frame);
  };
  wsHub.pushUser = (userId: number, event: Record<string, unknown>) => {
    userPushes.push({ userId, event });
  };
});

afterAll(async () => {
  wsHub.agentSend = origAgentSend;
  wsHub.agentConnected = origAgentConnected;
  wsHub.pushUser = origPushUser;
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
});

async function login(email: string, password = 'longenough1'): Promise<string> {
  if (!hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    hub.db
      .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
      .run(email, hashPassword(password), 'n', 'user', 'active');
  } else {
    hub.db.prepare("UPDATE users SET status = 'active' WHERE email = ?").run(email);
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

let tokA: string;
let idA: number;
let tokB: string;
let idB: number;
let projA: { id: number };

beforeAll(async () => {
  tokA = await login('revive-a@tp.test');
  idA = (hub.db.prepare("SELECT id FROM users WHERE email = 'revive-a@tp.test'").get() as { id: number }).id;
  tokB = await login('revive-b@tp.test');
  idB = (hub.db.prepare("SELECT id FROM users WHERE email = 'revive-b@tp.test'").get() as { id: number }).id;
  projA = createProject(hub.db, { user_id: idA, name: 'projRev', repo_path: '/home/lc/rev', base_branch: 'main' });
  const agentRow = createAgent(hub.db, {
    user_id: idA, project_id: projA.id, name: 'agentRev', token_hash: 'h-rev', key_mask: 'm',
    allowed_workdirs: ['/home/lc'], max_concurrency: 1,
  });
  updateAgentHeartbeat(hub.db, agentRow.id, { status: 'online', last_seen_at: new Date().toISOString() });
});

/* ---------- 夹具（服务层直连 hub.db） ---------- */

function mkSession(opts: { status?: 'active' | 'converted' | 'closed'; sessionId?: string | null } = {}): number {
  const res = chatService.createChatSessionForUser(hub.db, idA, projA.id);
  const sid = (res as { ok: true; session: { id: number } }).session.id;
  if (opts.sessionId !== undefined) {
    hub.db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run(opts.sessionId, sid);
  }
  if (opts.status && opts.status !== 'active') {
    hub.db.prepare('UPDATE chat_sessions SET status = ? WHERE id = ?').run(opts.status, sid);
  }
  return sid;
}

function mkChatMessage(sid: number, role: 'user' | 'agent', content: string, status = 'replied'): void {
  hub.db
    .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, ?, 'message', ?, ?)")
    .run(sid, role, content, status);
}

function mkTask(opts: { chatSessionId?: number | null; followupOf?: number | null; status?: string } = {}): { id: number; public_id: string } {
  const row = createTask(hub.db, {
    user_id: idA, project_id: projA.id, title: '任务', description: '描述', priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: opts.followupOf ?? null, parent_source: null, chat_session_id: opts.chatSessionId ?? null,
  });
  if (opts.status && opts.status !== 'pending') {
    updateTaskStatus(hub.db, row.id, idA, ['pending'], opts.status as 'running');
  }
  return { id: row.id, public_id: row.public_id };
}

function sessStatus(sid: number): string | null {
  return (hub.db.prepare('SELECT status FROM chat_sessions WHERE id = ?').get(sid) as { status: string } | undefined)?.status ?? null;
}

function taskById(id: number): Record<string, unknown> {
  return hub.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown>;
}

beforeEach(() => {
  sentFrames = [];
  userPushes = [];
});

describe('reviveChatSessionWithFirstMessageForUser（T-80 复活+首条原子）', () => {
  it('converted 会话：复活为 active + 首条 pending 消息落库 + chat_assign 派发（携 CLI resume）', () => {
    const sid = mkSession({ status: 'converted', sessionId: 'cli-old' });
    mkChatMessage(sid, 'user', '历史需求');
    mkChatMessage(sid, 'agent', '历史方案');
    const res = chatService.reviveChatSessionWithFirstMessageForUser(hub.db, idA, sid, '接续：加导出功能', 1);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(sessStatus(sid)).toBe('active');
    expect(res.message.status).toBe('pending');
    expect(res.message.content).toBe('接续：加导出功能');
    expect(res.session.session_id).toBe('cli-old');
    expect(res.dispatch.frame).toMatchObject({ type: 'chat_assign', chat_id: sid, message_id: res.message.id, session_id: 'cli-old' });
    // CLI 会话仍在 → prompt 直发用户消息 + 轻量语言提醒（resume 沿用既有上下文，首轮块仅在无 resume 时烘；T-97 提醒每轮附加）
    expect(res.dispatch.frame.prompt).toBe(`${chatService.CHAT_LANGUAGE_REMINDER}\n\n接续：加导出功能`);
  });

  it('closed / active 会话拒绝复活（session_not_active）；他人会话 404 语义', () => {
    const closedSid = mkSession({ status: 'closed' });
    expect(chatService.reviveChatSessionWithFirstMessageForUser(hub.db, idA, closedSid, 'x', 1)).toEqual({
      ok: false,
      code: 'session_not_active',
    });
    const activeSid = mkSession({ status: 'active' });
    expect(chatService.reviveChatSessionWithFirstMessageForUser(hub.db, idA, activeSid, 'x', 1)).toEqual({
      ok: false,
      code: 'session_not_active',
    });
    expect(chatService.reviveChatSessionWithFirstMessageForUser(hub.db, idB, closedSid, 'x', 1)).toEqual({
      ok: false,
      code: 'not_found',
    });
  });

  it('回合守卫：有进行中回合 → turn_in_progress；消息达上限 → message_cap（均不复活）', () => {
    const busySid = mkSession({ status: 'converted' });
    mkChatMessage(busySid, 'user', '进行中', 'pending');
    expect(chatService.reviveChatSessionWithFirstMessageForUser(hub.db, idA, busySid, 'x', 1)).toEqual({
      ok: false,
      code: 'turn_in_progress',
    });
    expect(sessStatus(busySid)).toBe('converted'); // 守卫失败不复活

    const capSid = mkSession({ status: 'converted' });
    for (let i = 0; i < CHAT_MESSAGE_CAP; i++) {
      mkChatMessage(capSid, 'user', `m${i}`);
    }
    expect(chatService.reviveChatSessionWithFirstMessageForUser(hub.db, idA, capSid, 'x', 1)).toEqual({
      ok: false,
      code: 'message_cap',
    });
    expect(sessStatus(capSid)).toBe('converted');
  });
});

describe('createTaskForUser 接续四校验放宽（converted 仅接续放行）', () => {
  it('接续 + converted：任务创建 + 会话复活 active + 绑定 + prompt 烘入沟通记录', () => {
    const sid = mkSession({ status: 'converted' });
    mkChatMessage(sid, 'user', '想要导出功能');
    mkChatMessage(sid, 'agent', '建议 CSV 起步');
    const src = mkTask({ chatSessionId: sid, status: 'done' });
    hub.db.prepare('UPDATE tasks SET chat_session_id = ? WHERE id = ?').run(sid, src.id);

    const res = createTaskForUser(hub.db, idA, {
      project_id: projA.id,
      title: '接续任务',
      followup_of: src.public_id,
      chat_session_id: sid,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(sessStatus(sid)).toBe('active'); // 复活
    expect(res.task.chat_session_id).toBe(sid); // 绑定
    expect(res.task.followup_of).toBe(src.id);
    const prompt = buildAssignPrompt(hub.db, res.task);
    expect(prompt).toContain('【需求沟通记录 · 自动生成】');
    expect(prompt).toContain('想要导出功能');
    expect(prompt).toContain('建议 CSV 起步');
  });

  it('接续 + converted + 被其他非终态任务占用 → chat_session_occupied；接续 + closed → session_not_active', () => {
    const occSid = mkSession({ status: 'converted' });
    mkTask({ chatSessionId: occSid, status: 'running' }); // 占用任务（非终态）
    const srcOcc = mkTask({ status: 'done' });
    expect(
      createTaskForUser(hub.db, idA, { project_id: projA.id, title: 'x', followup_of: srcOcc.public_id, chat_session_id: occSid }),
    ).toEqual({ ok: false, code: 'chat_session_occupied' });
    expect(sessStatus(occSid)).toBe('converted'); // 拒绝不复活

    const closedSid = mkSession({ status: 'closed' });
    const srcClosed = mkTask({ status: 'done' });
    expect(
      createTaskForUser(hub.db, idA, { project_id: projA.id, title: 'x', followup_of: srcClosed.public_id, chat_session_id: closedSid }),
    ).toEqual({ ok: false, code: 'session_not_active' }); // closed 不复活
    expect(sessStatus(closedSid)).toBe('closed');
  });

  it('非接续 + converted 仍拒绝（session_not_active）——放宽仅限接续场景', () => {
    const sid = mkSession({ status: 'converted' });
    expect(createTaskForUser(hub.db, idA, { project_id: projA.id, title: 'x', chat_session_id: sid })).toEqual({
      ok: false,
      code: 'session_not_active',
    });
    // parent_source（重派源）不视为接续：带 converted 会话同样拒绝
    const src = mkTask({ status: 'done' });
    expect(
      createTaskForUser(hub.db, idA, { project_id: projA.id, title: 'x', parent_source: src.public_id, chat_session_id: sid }),
    ).toEqual({ ok: false, code: 'session_not_active' });
    expect(sessStatus(sid)).toBe('converted');
  });

  it('接续 + active 会话：原放行路径不受影响（绑定 + 残留引用清除，回归不破）', () => {
    const sid = mkSession({ status: 'active' });
    const stale = mkTask({ chatSessionId: sid, status: 'cancelled' }); // 残留引用（软解绑）
    const src = mkTask({ status: 'done' });
    const res = createTaskForUser(hub.db, idA, {
      project_id: projA.id,
      title: '接续活跃会话',
      followup_of: src.public_id,
      chat_session_id: sid,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(sessStatus(sid)).toBe('active');
    expect(res.task.chat_session_id).toBe(sid);
    expect(taskById(stale.id).chat_session_id).toBeNull();
  });
});

describe('chatSessionTaskChain（绑定任务 followup_of 谱系追溯）', () => {
  // 真实流程：接续接管时 createTask 清空旧任务 chat_session_id（绑定排他），故会话恒 ≤1 绑定；
  // 谱系追溯跨会话——祖先未绑定本会话但 followup_of 引用在，仍可入链（T-120 修复核心）
  it('真实谱系：仅最新代绑定会话，祖先经 followup_of 追溯入链；链尾=最新绑定', () => {
    const sid = mkSession({});
    const t1 = mkTask({ status: 'done' }); // 接管时绑定被清空（真实流程）
    const t2 = mkTask({ chatSessionId: sid, followupOf: t1.id, status: 'done' });
    const chain = chatService.chatSessionTaskChain(hub.db, sid);
    expect(chain.map((r) => r.public_id)).toEqual([t1.public_id, t2.public_id]);
    expect(chatService.boundTaskRefOf(hub.db, sid)?.public_id).toBe(t2.public_id);
  });

  it('绑定任务的后代（未绑定本会话）亦入链：谱系含分支延续', () => {
    const sid = mkSession({});
    const t1 = mkTask({ status: 'done' });
    const t2 = mkTask({ chatSessionId: sid, followupOf: t1.id, status: 'done' });
    const t3 = mkTask({ followupOf: t2.id, status: 'running' }); // 后代未绑定
    expect(chatService.chatSessionTaskChain(hub.db, sid).map((r) => r.public_id)).toEqual([
      t1.public_id,
      t2.public_id,
      t3.public_id,
    ]);
  });

  it('跨用户 followup_of 引用不可解析 → 视为链头（IDOR 防线）；无绑定 → 空数组', () => {
    // followup_of 有 FK 保证行存在；「悬空」实际形态 = 指向他用户任务（user_id 过滤不命中）
    const projB = createProject(hub.db, { user_id: idB, name: 'projRevB', repo_path: '/home/lc/revb', base_branch: 'main' });
    const outsideB = createTask(hub.db, {
      user_id: idB, project_id: projB.id, title: '他用户任务', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 0,
      followup_of: null, parent_source: null, chat_session_id: null,
    });
    const sid = mkSession({});
    const t = mkTask({ chatSessionId: sid, followupOf: outsideB.id, status: 'done' });
    expect(chatService.chatSessionTaskChain(hub.db, sid).map((r) => r.public_id)).toEqual([t.public_id]);
    const emptySid = mkSession({});
    expect(chatService.chatSessionTaskChain(hub.db, emptySid)).toEqual([]);
  });

  it('toChatSessionDTO 携带 task_chain；REST 会话详情可见链条（真实谱系）', async () => {
    const sid = mkSession({ status: 'converted' });
    const t1 = mkTask({ status: 'done' });
    const t2 = mkTask({ chatSessionId: sid, followupOf: t1.id, status: 'done' });
    const dto = chatService.toChatSessionDTO(hub.db, hub.db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(sid) as never);
    expect(dto.task_chain.map((r) => r.public_id)).toEqual([t1.public_id, t2.public_id]);
    expect(dto.task?.public_id).toBe(t2.public_id);
    const res = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(res.statusCode).toBe(200);
    expect((res.json().session.task_chain as Array<{ public_id: string }>).map((r) => r.public_id)).toEqual([
      t1.public_id,
      t2.public_id,
    ]);
  });
});

describe('REST POST /api/chat/sessions/:id/revive', () => {
  it('converted 会话 → 201 {session: active, message: pending} + chat_assign 派发', async () => {
    const sid = mkSession({ status: 'converted', sessionId: 'cli-rest' });
    const res = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sid}/revive`,
      headers: auth(tokA),
      payload: { content: '接续沟通首条' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.session.status).toBe('active');
    expect(body.message.status).toBe('pending');
    expect(sentFrames.some((f) => f.type === 'chat_assign' && f.chat_id === sid)).toBe(true);
  });

  it('复活成功 → 属主收 chat.event 帧（T-133 实时收敛：接续对话框气泡即显、不等 Agent 应答）', async () => {
    const sid = mkSession({ status: 'converted' });
    const res = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sid}/revive`,
      headers: auth(tokA),
      payload: { content: '接续沟通首条' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    // 属主实时帧：chat.event + 会话 id + 落库首条消息行（与 201 响应同帧内容）
    const pushed = userPushes.find((p) => p.userId === idA && p.event.type === 'chat.event' && p.event.session_id === sid);
    expect(pushed).toBeDefined();
    expect(pushed?.event.message).toMatchObject({
      id: body.message.id,
      role: 'user',
      kind: 'message',
      status: 'pending',
      content: '接续沟通首条',
    });
    // 失败路径不推帧（守卫拒绝零副作用）
    userPushes = [];
    const closedSid = mkSession({ status: 'closed' });
    const denied = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${closedSid}/revive`,
      headers: auth(tokA),
      payload: { content: 'x' },
    });
    expect(denied.statusCode).toBe(409);
    expect(userPushes).toEqual([]);
  });

  it('closed → 409 session_not_active；他人会话 → 404；空文本无图 → 400；Agent 离线 → 409 no_agent_online（不复活）', async () => {
    const closedSid = mkSession({ status: 'closed' });
    const closed = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${closedSid}/revive`,
      headers: auth(tokA),
      payload: { content: 'x' },
    });
    expect(closed.statusCode).toBe(409);
    expect(closed.json()).toEqual({ error: 'session_not_active' });

    const other = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${closedSid}/revive`,
      headers: auth(tokB),
      payload: { content: 'x' },
    });
    expect(other.statusCode).toBe(404);

    const bad = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${closedSid}/revive`,
      headers: auth(tokA),
      payload: { content: '  ' },
    });
    expect(bad.statusCode).toBe(400);

    // Agent 离线：复活前置（resolveChatAgent 在服务层迁移前）→ 不落库不复活
    const convSid = mkSession({ status: 'converted' });
    const prev = wsHub.agentConnected;
    wsHub.agentConnected = () => false;
    try {
      const offline = await app.inject({
        method: 'POST',
        url: `/api/chat/sessions/${convSid}/revive`,
        headers: auth(tokA),
        payload: { content: 'x' },
      });
      expect(offline.statusCode).toBe(409);
      expect(offline.json()).toEqual({ error: 'no_agent_online' });
      expect(sessStatus(convSid)).toBe('converted');
    } finally {
      wsHub.agentConnected = prev;
    }
  });
});
