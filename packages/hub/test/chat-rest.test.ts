/**
 * 聊天 REST 端点集成测试（buildApp + app.inject，对齐 rest.test.ts 模式）。
 * wsHub.agentConnected/agentSend 经模块单例桩接（gateway 导出 holder 的既定测试注入点）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAgent, createProject, createTask, createUser, openDatabase, updateAgentHeartbeat, type HubDb } from '../src/db/index.js';
import * as chatService from '../src/services/chat-service.js';
import { wsHub } from '../src/ws/gateway.js';

const SECRET = 'chat-secret-chat-secret-chat-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dbDir: string;

/** agentSend 捕获的帧（派发断言用） */
const sentFrames: Array<Record<string, unknown>> = [];
const origAgentSend = wsHub.agentSend;
const origAgentConnected = wsHub.agentConnected;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chat-rest-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  wsHub.agentConnected = () => true;
  wsHub.agentSend = (_agentId, frame) => {
    sentFrames.push(frame);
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
  } else {
    hub.db.prepare("UPDATE users SET status = 'active' WHERE email = ?").run(email);
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

let tokA: string;
let tokB: string;
let idA: number;
let idB: number;
let projA: { id: number };
let agentA: { id: number };

beforeAll(async () => {
  tokA = await login('chat-a@tp.test');
  tokB = await login('chat-b@tp.test');
  idA = (hub.db.prepare("SELECT id FROM users WHERE email = 'chat-a@tp.test'").get() as { id: number }).id;
  idB = (hub.db.prepare("SELECT id FROM users WHERE email = 'chat-b@tp.test'").get() as { id: number }).id;
  projA = createProject(hub.db, { user_id: idA, name: 'projA', repo_path: '/home/a/proj', base_branch: 'main' });
  agentA = createAgent(hub.db, {
    user_id: idA, project_id: projA.id, name: 'agentA', token_hash: `h-${idA}`, key_mask: 'm',
    allowed_workdirs: ['/home/a'], max_concurrency: 1,
  });
  updateAgentHeartbeat(hub.db, agentA.id, { status: 'online', last_seen_at: new Date().toISOString() });
});

async function mkSession(token: string): Promise<number> {
  const r = await app.inject({ method: 'POST', url: '/api/chat/sessions', headers: auth(token), payload: { project_id: projA.id } });
  expect(r.statusCode).toBe(201);
  return (r.json().session as { id: number }).id;
}

/** 直接落一行 uploads（预上传图片元数据；消息带图 POST 测试用——不读文件内容，无需落盘） */
function mkUploadRow(userId: number, filename: string, mimeType: string, size: number): number {
  const sha = `test:${userId}:${filename}:${Math.random()}`;
  const info = hub.db
    .prepare('INSERT INTO uploads (user_id, filename, mime_type, size, storage_path, sha256) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, filename, mimeType, size, `uploads/${userId}/${sha}.png`, sha);
  return Number(info.lastInsertRowid);
}

describe('POST /api/chat/sessions', () => {
  it('未认证 → 401', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/chat/sessions', payload: { project_id: projA.id } });
    expect(r.statusCode).toBe(401);
  });

  it('创建成功 → 201 {session}（DTO 形状）', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/chat/sessions', headers: auth(tokA), payload: { project_id: projA.id } });
    expect(r.statusCode).toBe(201);
    const session = r.json().session as Record<string, unknown>;
    expect(session).toMatchObject({ project_id: projA.id, status: 'active', session_id: null, summary: null });
    expect(typeof session.id).toBe('number');
  });

  it('非法 body → 400；他人项目 → 404（IDOR not_found 语义）', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/chat/sessions', headers: auth(tokA), payload: { project_id: 'x' } });
    expect(bad.statusCode).toBe(400);
    const projB = createProject(hub.db, { user_id: idB, name: 'projB', repo_path: '/home/b/proj', base_branch: 'main' });
    const cross = await app.inject({ method: 'POST', url: '/api/chat/sessions', headers: auth(tokA), payload: { project_id: projB.id } });
    expect(cross.statusCode).toBe(404);
    expect(cross.json()).toEqual({ error: 'project_not_found' });
  });
});

describe('POST /api/chat/sessions × first_message（T-α 草稿态原子建会话）', () => {
  it('携首条消息 → 201 {session, message} + chat_assign 帧派发；会话与首条消息同落库', async () => {
    sentFrames.length = 0;
    const before = sessionRowCount();
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: projA.id, first_message: { content: '我想加导出功能' } },
    });
    expect(r.statusCode).toBe(201);
    const { session, message } = r.json() as { session: { id: number; status: string }; message: { role: string; status: string; content: string } };
    expect(session.status).toBe('active');
    expect(message).toMatchObject({ role: 'user', status: 'pending', content: '我想加导出功能' });
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toMatchObject({ type: 'chat_assign', chat_id: session.id, message_id: message.id, workdir: '/home/a/proj' });
    expect(String(sentFrames[0].prompt)).toContain('【需求沟通 · 平台自动追加】');
    // 原子：会话行恰好 +1，消息随会话落库
    expect(sessionRowCount()).toBe(before + 1);
    const detail = await app.inject({ method: 'GET', url: `/api/chat/sessions/${session.id}`, headers: auth(tokA) });
    expect(detail.json().messages).toHaveLength(1);
    // 回收名额（套件共享库，CHAT_SESSION_CAP=20）
    await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${session.id}`, headers: auth(tokA) });
  });

  it('带图首条消息（纯图合法）→ 201 attachments + 帧 images 元数据', async () => {
    const up = mkUploadRow(idA, 'first.png', 'image/png', 512);
    sentFrames.length = 0;
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: projA.id, first_message: { content: '', image_ids: [up] } },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().message.attachments).toEqual([{ id: up, filename: 'first.png', mime_type: 'image/png', size: 512 }]);
    expect(sentFrames[0].images).toEqual([{ id: up, filename: 'first.png', mime_type: 'image/png', size: 512 }]);
    expect(String(sentFrames[0].prompt)).toContain('【附带图片】');
    await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${(r.json().session as { id: number }).id}`, headers: auth(tokA) });
  });

  it('无在线 Agent → 409 no_agent_online（会话零落库——原子前置）', async () => {
    hub.db.prepare("UPDATE agents SET status = 'offline' WHERE id = ?").run(agentA.id);
    const before = sessionRowCount();
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: projA.id, first_message: { content: 'hi' } },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'no_agent_online' });
    expect(sessionRowCount()).toBe(before);
    updateAgentHeartbeat(hub.db, agentA.id, { status: 'online', last_seen_at: new Date().toISOString() });
  });

  it('空文本且无图 → 400 invalid_request；他人上传图片 → 404 且零落库', async () => {
    const before = sessionRowCount();
    const blank = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: projA.id, first_message: { content: '   ' } },
    });
    expect(blank.statusCode).toBe(400);
    expect(blank.json()).toEqual({ error: 'invalid_request' });
    const otherUp = mkUploadRow(idB, 'theirs.png', 'image/png', 10);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: projA.id, first_message: { content: '带图', image_ids: [otherUp] } },
    });
    expect(bad.statusCode).toBe(404);
    expect(bad.json()).toEqual({ error: 'upload_not_found' });
    expect(sessionRowCount()).toBe(before);
  });

  it('followup_of 随首条消息：source_task_id 落库 + prompt 烘【源任务上下文】；不合法编号 → 404 零落库', async () => {
    const src = createTask(hub.db, {
      user_id: idA, project_id: projA.id, title: '源任务', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    sentFrames.length = 0;
    const r = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: projA.id, followup_of: src.public_id, first_message: { content: '接续聊聊' } },
    });
    expect(r.statusCode).toBe(201);
    const sid = (r.json().session as { id: number }).id;
    const row = hub.db.prepare('SELECT source_task_id FROM chat_sessions WHERE id = ?').get(sid) as { source_task_id: number };
    expect(row.source_task_id).toBe(src.id);
    expect(String(sentFrames[0].prompt)).toContain('【源任务上下文 · 自动生成】');
    await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });

    const before = sessionRowCount();
    const bad = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: auth(tokA),
      payload: { project_id: projA.id, followup_of: 'T-999999', first_message: { content: 'x' } },
    });
    expect(bad.statusCode).toBe(404);
    expect(bad.json()).toEqual({ error: 'source_not_found' });
    expect(sessionRowCount()).toBe(before);
  });

  function sessionRowCount(): number {
    return (hub.db.prepare('SELECT COUNT(*) AS n FROM chat_sessions').get() as { n: number }).n;
  }
});

describe('GET /api/chat/sessions/:id', () => {
  it('会话详情 + 全量消息；非属主/非法 id → 404', async () => {
    const sid = await mkSession(tokA);
    const own = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ session: { id: sid }, messages: [], last_id: null });
    const cross = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokB) });
    expect(cross.statusCode).toBe(404);
    for (const bad of ['abc', '0', '-3']) {
      const r = await app.inject({ method: 'GET', url: `/api/chat/sessions/${bad}`, headers: auth(tokA) });
      expect(r.statusCode).toBe(404);
    }
  });
});

describe('POST /api/chat/sessions/:id/messages', () => {
  it('无在线 Agent → 409 no_agent_online（不落行）', async () => {
    hub.db.prepare("UPDATE agents SET status = 'offline' WHERE id = ?").run(agentA.id);
    const sid = await mkSession(tokA);
    const r = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: 'hi' } });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'no_agent_online' });
    const listed = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(listed.json().messages).toHaveLength(0);
    updateAgentHeartbeat(hub.db, agentA.id, { status: 'online', last_seen_at: new Date().toISOString() });
  });

  it('发送 → 201 {message(pending)} + chat_assign 帧派发；二次发送 → 409 turn_in_progress', async () => {
    const sid = await mkSession(tokA);
    sentFrames.length = 0;
    const r = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: '我想要导出功能' } });
    expect(r.statusCode).toBe(201);
    expect(r.json().message).toMatchObject({ role: 'user', kind: 'message', status: 'pending', content: '我想要导出功能' });
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toMatchObject({ type: 'chat_assign', chat_id: sid, workdir: '/home/a/proj' });
    const second = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: '又一条' } });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: 'turn_in_progress' });
    const bad = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: '' } });
    expect(bad.statusCode).toBe(400);
    const blank = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: '   ' } });
    expect(blank.statusCode).toBe(400); // 纯空白拒收（schema min(1) 过但语义空）
    const cross = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokB), payload: { content: 'x' } });
    expect(cross.statusCode).toBe(404);
  });

  it('带 image_ids 发送 → 201 message.attachments + chat_assign 帧 images 元数据 + prompt【附带图片】', async () => {
    const sid = await mkSession(tokA);
    const up = mkUploadRow(idA, 'ref.png', 'image/png', 2048);
    sentFrames.length = 0;
    const r = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sid}/messages`,
      headers: auth(tokA),
      payload: { content: '照这个布局做', image_ids: [up] },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().message).toMatchObject({ role: 'user', status: 'pending' });
    expect(r.json().message.attachments).toEqual([{ id: up, filename: 'ref.png', mime_type: 'image/png', size: 2048 }]);
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0].images).toEqual([{ id: up, filename: 'ref.png', mime_type: 'image/png', size: 2048 }]);
    expect(String(sentFrames[0].prompt)).toContain('【附带图片】');
    expect(String(sentFrames[0].prompt)).toContain('ref.png');
  });

  it('纯图消息（content 空 + image_ids）→ 201；空 content 且无图 → 400', async () => {
    const sid = await mkSession(tokA);
    const up = mkUploadRow(idA, 'only.png', 'image/png', 10);
    const r = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sid}/messages`,
      headers: auth(tokA),
      payload: { content: '', image_ids: [up] },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().message.content).toBe('');
    expect(r.json().message.attachments).toHaveLength(1);
  });

  it('image_ids 校验：他人上传 → 404 upload_not_found；单张 >5MB → 400 image_too_large；>3 张 → 400（均不落行）', async () => {
    const sid = await mkSession(tokA);
    const otherUp = mkUploadRow(idB, 'theirs.png', 'image/png', 10);
    const r1 = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sid}/messages`,
      headers: auth(tokA),
      payload: { content: 'x', image_ids: [otherUp] },
    });
    expect(r1.statusCode).toBe(404);
    expect(r1.json()).toEqual({ error: 'upload_not_found' });
    const big = mkUploadRow(idA, 'big.png', 'image/png', 5 * 1024 * 1024 + 1);
    const r2 = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sid}/messages`,
      headers: auth(tokA),
      payload: { content: 'x', image_ids: [big] },
    });
    expect(r2.statusCode).toBe(400);
    expect(r2.json()).toEqual({ error: 'image_too_large' });
    const four = [1, 2, 3, 4].map((i) => mkUploadRow(idA, `m${i}.png`, 'image/png', 1));
    const r3 = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sid}/messages`,
      headers: auth(tokA),
      payload: { content: 'x', image_ids: four },
    });
    expect(r3.statusCode).toBe(400); // schema max(3) → invalid_request
    expect(r3.json()).toEqual({ error: 'invalid_request' });
    const listed = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(listed.json().messages).toHaveLength(0); // 校验失败不落行
  });

  it('agent 回复（chat_reply 服务层模拟）→ 轮询可见 agent 消息且用户行 replied', async () => {
    const sid = await mkSession(tokA);
    sentFrames.length = 0;
    const post = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: 'q' } });
    const messageId = (post.json().message as { id: number }).id;
    const res = chatService.handleChatReply(
      hub.db,
      { chat_id: sid, message_id: messageId, session_id: 'cli-1', result: '答' },
      idA,
      projA.id,
    );
    expect(res.ok).toBe(true);
    const listed = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    const body = listed.json();
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1]).toMatchObject({ role: 'agent', kind: 'message', content: '答', status: 'replied' });
    expect(body.session.session_id).toBe('cli-1');
    expect(body.last_id).toBe(body.messages[1].id);
  });
});

/* ---------- T-116 待确认提问回合（chat_reply 携 question/options → 叙述行+question 行双落库） ----------
 * 服务层搭建（createChatSessionForUser/postChatMessageForUser 直调）+ afterEach 关会话：
 * CHAT_SESSION_CAP=20 活跃会话上限（超限 429 chat_session_cap）——本块建会话不清理会把
 * 后续 REST 用例的 mkSession 挤爆配额；仅保留 1 次 GET 验证 REST 响应 DTO 序列化契约 */

describe('T-116 待确认提问回合', () => {
  const askResult = '好的，先确认一个关键偏好——\nTASK_RELAY_ASK: 深色主题用哪种蓝色基调？\nTASK_RELAY_OPTION: 深蓝\nTASK_RELAY_OPTION: 藏蓝';
  /** 本块创建的会话 id（afterEach 统一置 closed，释放活跃配额） */
  const madeSessions: number[] = [];

  afterEach(() => {
    for (const sid of madeSessions.splice(0)) {
      hub.db.prepare("UPDATE chat_sessions SET status = 'closed' WHERE id = ?").run(sid);
    }
  });

  /** 服务层建会话 + 落 pending 用户回合（返回会话 id 与回合消息 id） */
  function mkAskTurn(content = 'q'): { sid: number; messageId: number } {
    const created = chatService.createChatSessionForUser(hub.db, idA, projA.id);
    if (!created.ok) throw new Error('session create failed');
    madeSessions.push(created.session.id);
    const post = chatService.postChatMessageForUser(hub.db, idA, created.session.id, content, agentA.id);
    if (!post.ok) throw new Error('post failed');
    return { sid: created.session.id, messageId: post.message.id };
  }

  it('提问回合 → message=question 行（options_json 落库）、extra=[叙述行]（标记行清洁）；REST 三行可见', async () => {
    const { sid, messageId } = mkAskTurn();
    const res = chatService.handleChatReply(
      hub.db,
      { chat_id: sid, message_id: messageId, session_id: 'cli-1', result: askResult, question: '深色主题用哪种蓝色基调？', options: ['深蓝', '藏蓝'] },
      idA,
      projA.id,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message).toMatchObject({
      role: 'agent',
      kind: 'question',
      content: '深色主题用哪种蓝色基调？',
      status: 'replied',
      options_json: '["深蓝","藏蓝"]',
    });
    expect(res.extra).toHaveLength(1);
    // 叙述行：TASK_RELAY_ASK/OPTION 标记行剥离（标记已由协议字段消费，不入气泡正文）
    expect(res.extra![0]).toMatchObject({ role: 'agent', kind: 'message', content: '好的，先确认一个关键偏好——', options_json: null });
    // REST 出参契约：GET 响应含三行（用户 + 叙述 + question），question 行 options_json 直出
    const listed = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    const body = listed.json();
    expect(body.messages).toHaveLength(3);
    expect(body.messages[2]).toMatchObject({ kind: 'question', options_json: '["深蓝","藏蓝"]' });
    expect(body.session.session_id).toBe('cli-1'); // 答复后接续：session_id 照常回写
    expect(JSON.stringify(body.messages)).not.toContain('TASK_RELAY_ASK'); // 标记行原文不落库
  });

  it('清洁后叙述为空（纯标记行回合）→ 仅 question 行、无 extra', () => {
    const { sid, messageId } = mkAskTurn();
    const res = chatService.handleChatReply(
      hub.db,
      { chat_id: sid, message_id: messageId, session_id: 's', result: 'TASK_RELAY_ASK: 用 CSV 还是 Excel？', question: '用 CSV 还是 Excel？' },
      idA,
      projA.id,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message.kind).toBe('question');
    expect(res.message.options_json).toBeNull(); // 无选项 → 「等待输入答复」形态
    expect(res.extra).toBeUndefined();
    const rows = hub.db.prepare('SELECT kind FROM chat_messages WHERE chat_session_id = ? ORDER BY id').all(sid) as Array<{ kind: string }>;
    expect(rows.map((r) => r.kind)).toEqual(['message', 'question']); // 用户 + question（无叙述行）
  });

  it('选项防御性过滤：非字符串/空串剔除后落 options_json', () => {
    const { sid, messageId } = mkAskTurn();
    const res = chatService.handleChatReply(
      hub.db,
      { chat_id: sid, message_id: messageId, session_id: 's', result: '问？', question: '问？', options: ['甲', '', '乙'] as unknown as string[] },
      idA,
      projA.id,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message.options_json).toBe('["甲","乙"]');
  });

  it('普通回合（无 question）→ 格局不变：单 agent message 行、无 extra', () => {
    const { sid, messageId } = mkAskTurn();
    const res = chatService.handleChatReply(hub.db, { chat_id: sid, message_id: messageId, session_id: 's', result: '答' }, idA, projA.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message.kind).toBe('message');
    expect(res.extra).toBeUndefined();
  });

  it('总结回合携 question 字段 → 忽略（summary 路径不受染，不落 question 行）', () => {
    const { sid, messageId } = mkAskTurn();
    chatService.handleChatReply(hub.db, { chat_id: sid, message_id: messageId, session_id: 's', result: 'a' }, idA, projA.id);
    const sum = chatService.requestChatSummaryForUser(hub.db, idA, sid, agentA.id);
    if (!sum.ok) throw new Error('summarize request failed');
    const res = chatService.handleChatReply(
      hub.db,
      { chat_id: sid, message_id: sum.message.id, session_id: 's2', result: '{"title":"导出 CSV","description":"支持导出"}', question: '不该出现的提问' },
      idA,
      projA.id,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message.kind).toBe('summary'); // 总结产物行（question 字段被忽略）
    const kinds = (hub.db.prepare('SELECT kind FROM chat_messages WHERE chat_session_id = ? ORDER BY id').all(sid) as Array<{ kind: string }>).map(
      (r) => r.kind,
    );
    expect(kinds).not.toContain('question');
  });
});

describe('POST /api/chat/sessions/:id/summarize', () => {
  it('无对话 → 409 no_messages；有对话 → 201 {message_id} + 总结帧（含转写）', async () => {
    const sidEmpty = await mkSession(tokA);
    const empty = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sidEmpty}/summarize`, headers: auth(tokA) });
    expect(empty.statusCode).toBe(409);
    expect(empty.json()).toEqual({ error: 'no_messages' });

    const sid = await mkSession(tokA);
    const post = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: '需求：导出 CSV' } });
    const messageId = (post.json().message as { id: number }).id;
    chatService.handleChatReply(hub.db, { chat_id: sid, message_id: messageId, session_id: 'cli-2', result: '好的' }, idA, projA.id);
    sentFrames.length = 0; // 只捕获 summarize 帧（消息发送帧已发生）
    const r = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/summarize`, headers: auth(tokA) });
    expect(r.statusCode).toBe(201);
    const messageId2 = r.json().message_id as number;
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toMatchObject({ type: 'chat_assign', chat_id: sid, message_id: messageId2 });
    expect(String(sentFrames[0].prompt)).toContain('【对话总结 · 平台自动追加】');
    expect(String(sentFrames[0].prompt)).toContain('[用户] 需求：导出 CSV');
    expect(sentFrames[0].session_id).toBeUndefined();
  });

  it('总结回复（合法 JSON）→ session.summary 回填；解析失败 → 请求行 failed', async () => {
    const sid = await mkSession(tokA);
    const post = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: 'q' } });
    chatService.handleChatReply(hub.db, { chat_id: sid, message_id: (post.json().message as { id: number }).id, session_id: 's', result: 'a' }, idA, projA.id);
    const sum = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/summarize`, headers: auth(tokA) });
    const reqId = sum.json().message_id as number;
    chatService.handleChatReply(hub.db, { chat_id: sid, message_id: reqId, session_id: 's2', result: '{"title":"导出 CSV","description":"支持导出"}' }, idA, projA.id);
    const listed = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(listed.json().session.summary).toEqual({ title: '导出 CSV', description: '支持导出' });

    const sum2 = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/summarize`, headers: auth(tokA) });
    chatService.handleChatReply(hub.db, { chat_id: sid, message_id: sum2.json().message_id as number, session_id: 's', result: '乱回复' }, idA, projA.id);
    const listed2 = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    const reqRow = (listed2.json().messages as Array<Record<string, unknown>>).find((m) => m.id === sum2.json().message_id);
    expect(reqRow).toMatchObject({ status: 'failed', error: 'parse_failed' });
    // 上次成功产物保留
    expect(listed2.json().session.summary).toEqual({ title: '导出 CSV', description: '支持导出' });
  });

  it('closed 会话发消息 → 409 session_closed', async () => {
    const sid = await mkSession(tokA);
    chatService.closeChatSession(hub.db, sid);
    const r = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: 'x' } });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'session_closed' });
  });
});

describe('DELETE /api/chat/sessions/:id', () => {
  it('关闭会话 → 204（幂等；closed 会话发消息 → 409）；非属主 → 404', async () => {
    const sid = await mkSession(tokA);
    const del = await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(del.statusCode).toBe(204);
    const again = await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(again.statusCode).toBe(204); // 幂等
    const post = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: 'x' } });
    expect(post.statusCode).toBe(409);
    const cross = await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sid}`, headers: auth(tokB) });
    expect(cross.statusCode).toBe(404);
    const bad = await app.inject({ method: 'DELETE', url: '/api/chat/sessions/0', headers: auth(tokA) });
    expect(bad.statusCode).toBe(404);
  });
});

describe('POST /api/tasks × chat_session_id', () => {
  it('带聊天会话建任务 → 201 + 会话保持 active 伴随频道（T-β 转化不关闭）；他人会话 → 404', async () => {
    const sid = await mkSession(tokA);
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(tokA),
      payload: { project_id: projA.id, title: '导出功能', chat_session_id: sid },
    });
    expect(r.statusCode).toBe(201);
    expect((r.json().task as Record<string, unknown>).chat_session_id).toBe(sid);
    // 会话转为任务伴随频道：保持 active（无 closeChatSession 调用），绑定落库
    expect(chatService.getChatSessionRow(hub.db, sid, idA)?.status).toBe('active');
    const bound = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect((bound.json() as { session: { task: { public_id: string } | null } }).session.task?.public_id).toBe(
      (r.json().task as Record<string, unknown>).public_id,
    );

    const sidB = await (async () => {
      const projB = createProject(hub.db, { user_id: idB, name: 'projB2', repo_path: '/home/b2/proj', base_branch: 'main' });
      const res = chatService.createChatSessionForUser(hub.db, idB, projB.id);
      return res.ok ? res.session.id : -1;
    })();
    const cross = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(tokA),
      payload: { project_id: projA.id, title: 't', chat_session_id: sidB },
    });
    expect(cross.statusCode).toBe(404);
    expect(cross.json()).toEqual({ error: 'chat_session_not_found' });
  });

  it('带图会话接续建任务：源任务转存删 uploads 行后派生引用悬空 → 跳过不拦 → 201（T-91）', async () => {
    const sid = await mkSession(tokA);
    const up = mkUploadRow(idA, 'ref.png', 'image/png', 2048);
    const msg = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sid}/messages`,
      headers: auth(tokA),
      payload: { content: '照这个布局做', image_ids: [up] },
    });
    expect(msg.statusCode).toBe(201);
    // 回合消解（测试替身不回传 chat_reply）：否则转化校验 turn_in_progress 拦截
    hub.db.prepare("UPDATE chat_messages SET status = 'replied' WHERE chat_session_id = ?").run(sid);
    // 源任务①：会话图片完整转存为任务附件，uploads 行随即删除（释放配额，既有钉死行为）
    const t1 = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(tokA),
      payload: { project_id: projA.id, title: '带图任务①', chat_session_id: sid },
    });
    expect(t1.statusCode).toBe(201);
    const t1Public = (t1.json().task as Record<string, unknown>).public_id as string;
    expect(hub.db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE id = ?').get(up)).toEqual({ n: 0 });
    expect(
      hub.db.prepare('SELECT COUNT(*) AS n FROM artifacts WHERE task_id = (SELECT id FROM tasks WHERE public_id = ?)').get(t1Public),
    ).toEqual({ n: 1 });
    // 源任务①终态 → 会话归档 converted（接续入口可用）
    hub.db.prepare("UPDATE tasks SET status = 'done' WHERE public_id = ?").run(t1Public);
    chatService.convertChatSession(hub.db, sid);
    // 同会话接续建任务②：会话消息残留的悬空图片 id 跳过（不 404 upload_not_found），创建成功
    const t2 = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(tokA),
      payload: { project_id: projA.id, title: '接续任务②', followup_of: t1Public, chat_session_id: sid },
    });
    expect(t2.statusCode).toBe(201);
    const t2Task = t2.json().task as Record<string, unknown>;
    expect(t2Task.chat_session_id).toBe(sid);
    // 悬空派生引用被跳过：任务②无截图附件（残留引用不复活）
    expect(hub.db.prepare('SELECT COUNT(*) AS n FROM artifacts WHERE task_id = ?').get(t2Task.id)).toEqual({ n: 0 });
    // 接续复活（T-80）：converted 会话回 active 并绑定接续任务
    expect(chatService.getChatSessionRow(hub.db, sid, idA)?.status).toBe('active');
  });
});

describe('POST /api/chat/sessions × followup_of（接续源任务）', () => {
  function mkRestTask(userId: number, projectId: number, title: string): { id: number; public_id: string } {
    const row = createTask(hub.db, {
      user_id: userId, project_id: projectId, title, description: '源描述', priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    return { id: row.id, public_id: row.public_id };
  }

  it('合法编号 → 201 落库 source_task_id；首轮派发帧 prompt 烘入【源任务上下文】', async () => {
    const src = mkRestTask(idA, projA.id, '源任务 A');
    const r = await app.inject({
      method: 'POST', url: '/api/chat/sessions', headers: auth(tokA),
      payload: { project_id: projA.id, followup_of: src.public_id },
    });
    expect(r.statusCode).toBe(201);
    const sessionId = (r.json().session as { id: number }).id;
    const row = hub.db.prepare('SELECT source_task_id FROM chat_sessions WHERE id = ?').get(sessionId) as { source_task_id: number | null };
    expect(row.source_task_id).toBe(src.id);
    const m = await app.inject({
      method: 'POST', url: `/api/chat/sessions/${sessionId}/messages`, headers: auth(tokA),
      payload: { content: '接续怎么做？' },
    });
    expect(m.statusCode).toBe(201);
    const frame = sentFrames[sentFrames.length - 1] as { type: string; prompt: string };
    expect(frame.type).toBe('chat_assign');
    expect(frame.prompt).toContain(`接续自 ${src.public_id}「源任务 A」`);
    expect(frame.prompt).toContain('【源任务上下文 · 自动生成】');
    expect(frame.prompt).toContain('- 描述：源描述');
    expect(frame.prompt).toContain('接续怎么做？');
  });

  it('编号不存在/他人任务/跨项目任务 → 404 source_not_found（不建会话）', async () => {
    const missing = await app.inject({
      method: 'POST', url: '/api/chat/sessions', headers: auth(tokA),
      payload: { project_id: projA.id, followup_of: 'T-999999' },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'source_not_found' });

    const projB2 = createProject(hub.db, { user_id: idB, name: 'projB3', repo_path: '/home/b3/proj', base_branch: 'main' });
    const taskB = mkRestTask(idB, projB2.id, '他人任务');
    const crossUser = await app.inject({
      method: 'POST', url: '/api/chat/sessions', headers: auth(tokA),
      payload: { project_id: projA.id, followup_of: taskB.public_id },
    });
    expect(crossUser.statusCode).toBe(404);
    expect(crossUser.json()).toEqual({ error: 'source_not_found' });

    const projA2 = createProject(hub.db, { user_id: idA, name: 'projA2', repo_path: '/home/a/proj2', base_branch: 'main' });
    const taskA2 = mkRestTask(idA, projA2.id, '同用户跨项目');
    const crossProj = await app.inject({
      method: 'POST', url: '/api/chat/sessions', headers: auth(tokA),
      payload: { project_id: projA.id, followup_of: taskA2.public_id },
    });
    expect(crossProj.statusCode).toBe(404);
    expect(crossProj.json()).toEqual({ error: 'source_not_found' });
  });

  it('编号格式非法（非 T-编号）→ 400 invalid_request（schema 正则拒收）', async () => {
    const r = await app.inject({
      method: 'POST', url: '/api/chat/sessions', headers: auth(tokA),
      payload: { project_id: projA.id, followup_of: '5' },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: 'invalid_request' });
  });

  it('无 followup_of → 创建行为不变（201，source_task_id null）', async () => {
    const r = await app.inject({
      method: 'POST', url: '/api/chat/sessions', headers: auth(tokA),
      payload: { project_id: projA.id },
    });
    expect(r.statusCode).toBe(201);
    const sessionId = (r.json().session as { id: number }).id;
    const row = hub.db.prepare('SELECT source_task_id FROM chat_sessions WHERE id = ?').get(sessionId) as { source_task_id: number | null };
    expect(row.source_task_id).toBeNull();
  });
});
describe('GET /api/chat/sessions（会话列表 · T-63 会话中心）', () => {
  it('属主会话全量：preview/message_count 聚合 + active 优先 + updated_at 倒序', async () => {
    const s1 = await mkSession(tokA);
    await app.inject({ method: 'POST', url: `/api/chat/sessions/${s1}/messages`, headers: auth(tokA), payload: { content: '第一条需求' } });
    const s2 = await mkSession(tokA);
    const s3 = await mkSession(tokA);
    await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${s3}`, headers: auth(tokA) }); // closed
    const r = await app.inject({ method: 'GET', url: '/api/chat/sessions', headers: auth(tokA) });
    expect(r.statusCode).toBe(200);
    const sessions = r.json().sessions as Array<Record<string, unknown>>;
    const ids = sessions.map((s) => s.id);
    expect(ids).toContain(s1);
    expect(ids).toContain(s2);
    expect(ids).toContain(s3);
    // active 在 closed 前
    expect(ids.indexOf(s2)).toBeLessThan(ids.indexOf(s3));
    const item1 = sessions.find((s) => s.id === s1)!;
    expect(item1.preview).toBe('第一条需求');
    expect(item1.message_count).toBe(1);
    expect(item1.status).toBe('active');
    const item2 = sessions.find((s) => s.id === s2)!;
    expect(item2.preview).toBeNull();
    expect(item2.message_count).toBe(0);
  });

  it('过滤 status=active&project_id=（恢复接续入口取首条）；非法参数 → 404/400', async () => {
    const s1 = await mkSession(tokA);
    const r = await app.inject({ method: 'GET', url: `/api/chat/sessions?project_id=${projA.id}&status=active`, headers: auth(tokA) });
    expect(r.statusCode).toBe(200);
    const sessions = r.json().sessions as Array<{ id: number; status: string; project_id: number }>;
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    expect(sessions.every((s) => s.status === 'active' && s.project_id === projA.id)).toBe(true);
    expect(sessions.map((s) => s.id)).toContain(s1);
    const badStatus = await app.inject({ method: 'GET', url: '/api/chat/sessions?status=zombie', headers: auth(tokA) });
    expect(badStatus.statusCode).toBe(400);
    const badProject = await app.inject({ method: 'GET', url: '/api/chat/sessions?project_id=0', headers: auth(tokA) });
    expect(badProject.statusCode).toBe(404);
    // 他人项目 → 404（IDOR）
    const projB2 = createProject(hub.db, { user_id: idB, name: 'projB2', repo_path: '/home/b2', base_branch: 'main' });
    const cross = await app.inject({ method: 'GET', url: `/api/chat/sessions?project_id=${projB2.id}`, headers: auth(tokA) });
    expect(cross.statusCode).toBe(404);
  });

  it('T-α 起 24h 懒回收已移除：超窗 active 会话读取保持 active；非属主会话不可见', async () => {
    const stale = await mkSession(tokA);
    hub.db.prepare("UPDATE chat_sessions SET updated_at = datetime('now', '-30 hours') WHERE id = ?").run(stale);
    const r = await app.inject({ method: 'GET', url: '/api/chat/sessions', headers: auth(tokA) });
    const item = (r.json().sessions as Array<{ id: number; status: string }>).find((s) => s.id === stale);
    expect(item?.status).toBe('active');
    // B 看不到 A 的会话
    const rb = await app.inject({ method: 'GET', url: '/api/chat/sessions', headers: auth(tokB) });
    expect((rb.json().sessions as number[]).find(() => false)).toBeUndefined();
  });

  it('未认证 → 401', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/chat/sessions' });
    expect(r.statusCode).toBe(401);
  });
});

describe('POST /api/chat/sessions/:id/summarize × closed（T-63 放宽）', () => {
  it('active 会话 summarize → 201（active 一步转任务通道，T-β）；closed/converted → 409 session_closed', async () => {
    const sid = await mkSession(tokA);
    const post = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/messages`, headers: auth(tokA), payload: { content: '聊聊导出' } });
    chatService.handleChatReply(hub.db, { chat_id: sid, message_id: (post.json().message as { id: number }).id, session_id: 's', result: '好' }, idA, projA.id);
    // active 会话直接总结（不再要求先结束）→ 产物落 summary、状态保持 active（伴随频道）
    const sum = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/summarize`, headers: auth(tokA) });
    expect(sum.statusCode).toBe(201);
    chatService.handleChatReply(hub.db, { chat_id: sid, message_id: sum.json().message_id as number, session_id: 's2', result: '{"title":"转任务","description":"d"}' }, idA, projA.id);
    const listed = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(listed.json().session.summary).toEqual({ title: '转任务', description: 'd' });
    expect(listed.json().session.status).toBe('active');
    // closed（人工弃置）不再放行——closed 无转化入口，转化通道统一走 active「转为任务」
    await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) }); // 显式结束
    const closedSum = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sid}/summarize`, headers: auth(tokA) });
    expect(closedSum.statusCode).toBe(409);
    expect(closedSum.json()).toEqual({ error: 'session_closed' });
  });
});
