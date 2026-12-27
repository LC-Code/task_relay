/**
 * T-137 聊天回合中断与编辑重发集成测试（buildApp + app.inject，对齐 chat-rest.test.ts 模式）。
 * wsHub.agentSend/agentConnected/pushUser 经模块单例桩接；caps 能力经 SQL 直写 agents.caps_json
 * （hello 落库同列，测试免真 WS 握手）。
 * 覆盖：cancel 端点（happy/旧 agent 降级 409/无 pending 幂等 409/IDOR 404）、detail cancel_supported、
 * edit 端点（原址覆盖+resume 派发/守卫 409）、handleChatCancelled（partial 行/session_id 回写/幂等）。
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
import * as chatService from '../src/services/chat-service.js';
import { wsHub } from '../src/ws/gateway.js';

const SECRET = 'cancel-secret-cancel-secret-cancel-se-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dbDir: string;

const sentFrames: Array<Record<string, unknown>> = [];
const pushedEvents: Array<Record<string, unknown>> = [];
const origAgentSend = wsHub.agentSend;
const origAgentConnected = wsHub.agentConnected;
const origPushUser = wsHub.pushUser;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chat-cancel-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  wsHub.agentConnected = () => true;
  wsHub.agentSend = (_agentId, frame) => {
    sentFrames.push(frame);
  };
  wsHub.pushUser = (_userId, frame) => {
    pushedEvents.push(frame);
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
  hub.db
    .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
    .run(email, hashPassword(password), 'n', 'user', 'active');
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

let tokA: string;
let idA: number;
let projA: { id: number };
let agentA: { id: number };

beforeAll(async () => {
  tokA = await login('cancel-a@tp.test');
  idA = (hub.db.prepare("SELECT id FROM users WHERE email = 'cancel-a@tp.test'").get() as { id: number }).id;
  projA = createProject(hub.db, { user_id: idA, name: 'projCancel', repo_path: '/home/a/proj', base_branch: 'main' });
  agentA = createAgent(hub.db, {
    user_id: idA, project_id: projA.id, name: 'agentCancel', token_hash: `h-${idA}`, key_mask: 'm',
    allowed_workdirs: ['/home/a'], max_concurrency: 1,
  });
  updateAgentHeartbeat(hub.db, agentA.id, { status: 'online', last_seen_at: new Date().toISOString() });
});

/** 建会话 + 发一条消息（pending 回合）；返回会话 id 与用户消息行 id */
async function mkSessionWithPending(token: string): Promise<{ sessionId: number; messageId: number }> {
  const created = await app.inject({ method: 'POST', url: '/api/chat/sessions', headers: auth(token), payload: { project_id: projA.id } });
  const sessionId = created.json().session.id as number;
  const posted = await app.inject({
    method: 'POST',
    url: `/api/chat/sessions/${sessionId}/messages`,
    headers: auth(token),
    payload: { content: '原始措辞' },
  });
  return { sessionId, messageId: posted.json().message.id as number };
}

const setCaps = (agentId: number, caps: string[] | null): void => {
  hub.db.prepare('UPDATE agents SET caps_json = ? WHERE id = ?').run(caps ? JSON.stringify(caps) : null, agentId);
};

describe('中断端点 POST /api/chat/sessions/:id/cancel（T-137）', () => {
  it('happy：pending 回合 → 200 行置 cancelled + chat_cancel 帧下发 + chat.event 推属主', async () => {
    setCaps(agentA.id, ['chat_cancel']);
    const { sessionId, messageId } = await mkSessionWithPending(tokA);
    sentFrames.length = 0;
    pushedEvents.length = 0;
    const res = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/cancel`, headers: auth(tokA) });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toMatchObject({ id: messageId, status: 'cancelled' });
    expect(sentFrames).toEqual([{ type: 'chat_cancel', chat_id: sessionId, message_id: messageId }]);
    expect(pushedEvents.some((f) => f.type === 'chat.event' && (f.session_id as number) === sessionId)).toBe(true);
    const row = hub.db.prepare('SELECT status FROM chat_messages WHERE id = ?').get(messageId) as { status: string };
    expect(row.status).toBe('cancelled');
  });

  it('旧 agent 无 chat_cancel cap → 409 cancel_unsupported，行保持 pending（不产生半态）', async () => {
    setCaps(agentA.id, ['upgrade']);
    const { sessionId, messageId } = await mkSessionWithPending(tokA);
    sentFrames.length = 0;
    const res = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/cancel`, headers: auth(tokA) });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('cancel_unsupported');
    expect(sentFrames).toHaveLength(0);
    const row = hub.db.prepare('SELECT status FROM chat_messages WHERE id = ?').get(messageId) as { status: string };
    expect(row.status).toBe('pending');
  });

  it('无 pending 回合（重复中断）→ 409 no_pending_turn 幂等无副作用', async () => {
    setCaps(agentA.id, ['chat_cancel']);
    const { sessionId } = await mkSessionWithPending(tokA);
    const first = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/cancel`, headers: auth(tokA) });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/cancel`, headers: auth(tokA) });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe('no_pending_turn');
  });

  it('IDOR：他人会话 → 404 not_found', async () => {
    const tokOther = await login('cancel-other@tp.test');
    const res = await app.inject({ method: 'POST', url: '/api/chat/sessions/9999/cancel', headers: auth(tokOther) });
    expect(res.statusCode).toBe(404);
  });

  it('detail 响应 cancel_supported：有 cap → true；旧 agent → false（web 隐藏中断按钮依据）', async () => {
    setCaps(agentA.id, ['chat_cancel']);
    const { sessionId } = await mkSessionWithPending(tokA);
    const withCap = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}`, headers: auth(tokA) });
    expect(withCap.json().cancel_supported).toBe(true);
    setCaps(agentA.id, null);
    const without = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}`, headers: auth(tokA) });
    expect(without.json().cancel_supported).toBe(false);
  });
});

describe('编辑重发端点 POST /api/chat/sessions/:id/messages/:messageId/edit（T-137）', () => {
  it('happy：原址覆盖 + edited_at 标记 + status 重置 pending + chat_assign 带 resume 派发', async () => {
    setCaps(agentA.id, ['chat_cancel']);
    const { sessionId, messageId } = await mkSessionWithPending(tokA);
    // 先消解回合（replied + session_id 落库），模拟「回复完成后发现措辞需修改」
    hub.db
      .prepare("UPDATE chat_messages SET status = 'replied' WHERE id = ?")
      .run(messageId);
    hub.db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('sid-prev', sessionId);
    sentFrames.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/messages/${messageId}/edit`,
      headers: auth(tokA),
      payload: { content: '修改后的措辞' },
    });
    expect(res.statusCode).toBe(200);
    const msg = res.json().message;
    expect(msg).toMatchObject({ id: messageId, content: '修改后的措辞', status: 'pending' });
    expect(msg.edited_at).toBeTruthy();
    const row = hub.db.prepare('SELECT content, edited_at, status FROM chat_messages WHERE id = ?').get(messageId) as {
      content: string;
      edited_at: string | null;
      status: string;
    };
    expect(row).toMatchObject({ content: '修改后的措辞', status: 'pending' });
    expect(row.edited_at).toBeTruthy();
    // 派发帧：新回合带 resume（session_id=prev）→ CLI 会话上下文接续不丢
    const assign = sentFrames.find((f) => f.type === 'chat_assign');
    expect(assign).toBeDefined();
    expect(assign!.session_id).toBe('sid-prev');
    expect(String(assign!.prompt)).toContain('修改后的措辞');
  });

  it('守卫：在跑回合（pending）→ 409 turn_in_progress；agent 行 → 409 not_editable', async () => {
    const { sessionId, messageId } = await mkSessionWithPending(tokA);
    const busy = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/messages/${messageId}/edit`,
      headers: auth(tokA),
      payload: { content: 'x' },
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toBe('turn_in_progress');
    // 消解后编辑 agent 行 → not_editable
    hub.db.prepare("UPDATE chat_messages SET status = 'replied' WHERE id = ?").run(messageId);
    const agentRow = hub.db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'agent', 'message', 'r', 'replied')")
      .run(sessionId) as { lastInsertRowid: number | bigint };
    const notEditable = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/messages/${Number(agentRow.lastInsertRowid)}/edit`,
      headers: auth(tokA),
      payload: { content: 'x' },
    });
    expect(notEditable.statusCode).toBe(409);
    expect(notEditable.json().error).toBe('not_editable');
  });

  it('空文本 → 400 invalid_request；closed 会话 → 409 session_closed', async () => {
    const { sessionId, messageId } = await mkSessionWithPending(tokA);
    hub.db.prepare("UPDATE chat_messages SET status = 'replied' WHERE id = ?").run(messageId);
    const empty = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/messages/${messageId}/edit`,
      headers: auth(tokA),
      payload: { content: '   ' },
    });
    expect(empty.statusCode).toBe(400);
    chatService.closeChatSession(hub.db, sessionId);
    const closed = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/messages/${messageId}/edit`,
      headers: auth(tokA),
      payload: { content: 'x' },
    });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().error).toBe('session_closed');
  });
});

describe('handleChatCancelled 回执（T-137：agent 终止回合后上行）', () => {
  it('partial 原文落 cancelled agent 行 + session_id 回写（resume 接续性保持）', () => {
    setCaps(agentA.id, ['chat_cancel']);
    const sid = chatService.createChatSessionForUser(hub.db, idA, projA.id);
    if (!sid.ok) throw new Error('seed failed');
    const sessionId = sid.session.id;
    const info = hub.db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', 'q', 'pending')")
      .run(sessionId);
    const messageId = Number(info.lastInsertRowid);
    hub.db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('sid-old', sessionId);
    const res = chatService.handleChatCancelled(
      hub.db,
      { chat_id: sessionId, message_id: messageId, session_id: 'sid-new', partial_result: '中断前的部分回复' },
      idA,
      projA.id,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message).toMatchObject({ role: 'agent', status: 'cancelled', content: '中断前的部分回复' });
    const userRow = hub.db.prepare('SELECT status FROM chat_messages WHERE id = ?').get(messageId) as { status: string };
    expect(userRow.status).toBe('cancelled');
    const session = hub.db.prepare('SELECT session_id FROM chat_sessions WHERE id = ?').get(sessionId) as { session_id: string };
    expect(session.session_id).toBe('sid-new');
  });

  it('幂等：重复回执不重落 partial 行；归属不符 not_found；回合缺失 stale', () => {
    const sid = chatService.createChatSessionForUser(hub.db, idA, projA.id);
    if (!sid.ok) throw new Error('seed failed');
    const sessionId = sid.session.id;
    const info = hub.db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', 'q', 'pending')")
      .run(sessionId);
    const messageId = Number(info.lastInsertRowid);
    const frame = { chat_id: sessionId, message_id: messageId, partial_result: '部分' };
    const first = chatService.handleChatCancelled(hub.db, frame, idA, projA.id);
    expect(first.ok).toBe(true);
    const second = chatService.handleChatCancelled(hub.db, frame, idA, projA.id);
    expect(second.ok).toBe(true);
    const partialCount = (
      hub.db
        .prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND role = 'agent' AND status = 'cancelled'")
        .get(sessionId) as { n: number }
    ).n;
    expect(partialCount).toBe(1);
    expect(chatService.handleChatCancelled(hub.db, frame, idA + 1000, projA.id).ok).toBe(false);
    expect(chatService.handleChatCancelled(hub.db, { ...frame, message_id: 999999 }, idA, projA.id).ok).toBe(false);
  });

  it('中断→编辑重发链：cancelled 用户行可编辑（status 非 pending），新回合 resume 接续', async () => {
    setCaps(agentA.id, ['chat_cancel']);
    const { sessionId, messageId } = await mkSessionWithPending(tokA);
    const cancelRes = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/cancel`, headers: auth(tokA) });
    expect(cancelRes.statusCode).toBe(200);
    // agent 回执 partial（折叠标记数据源）
    chatService.handleChatCancelled(hub.db, { chat_id: sessionId, message_id: messageId, session_id: 'sid-x', partial_result: '半截回复' }, idA, projA.id);
    hub.db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('sid-x', sessionId);
    sentFrames.length = 0;
    const editRes = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/messages/${messageId}/edit`,
      headers: auth(tokA),
      payload: { content: '改口后的新措辞' },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().message).toMatchObject({ status: 'pending', content: '改口后的新措辞' });
    const assign = sentFrames.find((f) => f.type === 'chat_assign');
    expect(assign!.session_id).toBe('sid-x'); // resume 接续：中断回合内容已入 CLI 会话，不丢上下文
  });
});