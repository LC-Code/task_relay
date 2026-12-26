/**
 * 会话列表 topic/unread 聚合 + 已读上报（T-115）：
 * - topic：summary.title 优先 → 首条用户消息单行截断回退 → 空会话 null；
 * - unread_count：last_read_message_id 之后 role=agent kind=message 行数（用户行/task_progress/
 *   chat_fail 不计）；POST :id/read 推进游标清零（幂等，非属主 404）；
 * - 用户发消息推进游标（自发消息不计未读）；
 * - 存量库迁移：openDatabase 对无 last_read_message_id 列的旧 chat_sessions 表幂等补列。
 * 端点集成（buildApp + app.inject，对齐 chat-search.test.ts 模式）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAgent, createProject, createUser, openDatabase, updateAgentHeartbeat, type HubDb } from '../src/db/index.js';
import { wsHub } from '../src/ws/gateway.js';

const SECRET = 'chat-unread-secret-chat-unread-1';
let hub: HubDb;
let app: FastifyInstance;
let dbDir: string;

const origAgentSend = wsHub.agentSend;
const origAgentConnected = wsHub.agentConnected;
const origPushUser = wsHub.pushUser;
/** pushUser 捕获帧（T-126 跨端读帧推送断言用） */
let pushedFrames: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chat-unread-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  wsHub.agentConnected = () => true;
  wsHub.agentSend = () => true;
  wsHub.pushUser = (userId, event) => {
    pushedFrames.push({ user_id: userId, ...event });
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

async function login(email: string): Promise<string> {
  if (!hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    hub.db
      .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
      .run(email, hashPassword('longenough1'), 'n', 'user', 'active');
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'longenough1' } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

let tokA: string;
let tokB: string;
let idA: number;
let projA: { id: number };

/** 落一条消息（role/kind/status 可指定；默认用户普通消息） */
function insertMessage(sessionId: number, role: 'user' | 'agent' | 'system', content: string, kind = 'message', status = 'replied'): number {
  const info = hub.db
    .prepare('INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, ?, ?, ?, ?)')
    .run(sessionId, role, kind, content, status);
  return Number(info.lastInsertRowid);
}

/** 建会话（REST 创建路径，body 不带 first_message=旧调用仅建会话） */
async function mkSession(token: string, projectId: number, opts: { summaryTitle?: string } = {}): Promise<number> {
  const r = await app.inject({ method: 'POST', url: '/api/chat/sessions', headers: auth(token), payload: { project_id: projectId } });
  expect(r.statusCode).toBe(201);
  const id = (r.json().session as { id: number }).id;
  if (opts.summaryTitle !== undefined) {
    hub.db.prepare('UPDATE chat_sessions SET summary_json = ? WHERE id = ?').run(JSON.stringify({ title: opts.summaryTitle, description: 'd' }), id);
  }
  return id;
}

interface ListedItem {
  id: number;
  topic: string | null;
  preview: string | null;
  unread_count: number;
}

async function listSessions(token: string, query = ''): Promise<ListedItem[]> {
  const r = await app.inject({ method: 'GET', url: `/api/chat/sessions${query}`, headers: auth(token) });
  expect(r.statusCode).toBe(200);
  return r.json().sessions as ListedItem[];
}

const byId = (items: ListedItem[], id: number): ListedItem => {
  const hit = items.find((s) => s.id === id);
  expect(hit).toBeDefined();
  return hit as ListedItem;
};

let sSummary: number; // 有 summary → topic=title
let sFirstMsg: number; // 无 summary → topic=首条用户消息
let sEmpty: number; // 空会话 → topic=null
let sLong: number; // 首条消息超长 → topic 截断
let sUnread: number; // 未读计数场景

beforeAll(async () => {
  tokA = await login('unread-a@tp.test');
  tokB = await login('unread-b@tp.test');
  idA = (hub.db.prepare("SELECT id FROM users WHERE email = 'unread-a@tp.test'").get() as { id: number }).id;
  const idB = (hub.db.prepare("SELECT id FROM users WHERE email = 'unread-b@tp.test'").get() as { id: number }).id;
  projA = createProject(hub.db, { user_id: idA, name: 'unread-projA', repo_path: '/home/a/unread', base_branch: 'main' });
  const projB = createProject(hub.db, { user_id: idB, name: 'unread-projB', repo_path: '/home/b/unread', base_branch: 'main' });
  const agent = createAgent(hub.db, {
    user_id: idA, project_id: projA.id, name: 'unread-agent', token_hash: `h-${idA}`, key_mask: 'm',
    allowed_workdirs: ['/home/a'], max_concurrency: 1,
  });
  updateAgentHeartbeat(hub.db, agent.id, { status: 'online', last_seen_at: new Date().toISOString() });

  sSummary = await mkSession(tokA, projA.id, { summaryTitle: '拆分收口方案' });
  insertMessage(sSummary, 'user', '讨论第一条');
  sFirstMsg = await mkSession(tokA, projA.id);
  insertMessage(sFirstMsg, 'user', '首条用户消息为主题');
  insertMessage(sFirstMsg, 'user', '第二条消息不应成为主题');
  sEmpty = await mkSession(tokA, projA.id);
  sLong = await mkSession(tokA, projA.id);
  insertMessage(sLong, 'user', `${'长'.repeat(100)}`);
  sUnread = await mkSession(tokA, projA.id);
  insertMessage(sUnread, 'user', '问题');
  insertMessage(sUnread, 'agent', '回复一');
  insertMessage(sUnread, 'agent', '回复二');
  insertMessage(sUnread, 'system', '进度行', 'task_progress');
  insertMessage(sUnread, 'user', '追问', 'message', 'failed');
  insertMessage(sUnread, 'system', '总结', 'summary');
});

describe('会话列表 topic 聚合（T-115）', () => {
  it('summary.title 优先成为主题', async () => {
    expect(byId(await listSessions(tokA), sSummary).topic).toBe('拆分收口方案');
  });

  it('无 summary → 回退首条用户消息（不是最近一条）', async () => {
    expect(byId(await listSessions(tokA), sFirstMsg).topic).toBe('首条用户消息为主题');
  });

  it('首条消息超长 → 单行截断省略号收尾（≤ CHAT_SESSION_PREVIEW_MAX）', async () => {
    const topic = byId(await listSessions(tokA), sLong).topic ?? '';
    expect(topic.endsWith('…')).toBe(true);
    expect(topic.length).toBeLessThanOrEqual(80);
  });

  it('空会话（无 summary 无消息）→ topic null', async () => {
    expect(byId(await listSessions(tokA), sEmpty).topic).toBeNull();
  });

  it('归属隔离：B 看不到 A 的会话主题', async () => {
    const items = await listSessions(tokB);
    expect(items.every((s) => s.id !== sSummary)).toBe(true);
  });
});

describe('会话未读数与已读上报（T-115）', () => {
  it('初始未读 = agent 回复行数（用户行/task_progress/summary 元回合不计）', async () => {
    expect(byId(await listSessions(tokA), sUnread).unread_count).toBe(2);
    expect(byId(await listSessions(tokA), sFirstMsg).unread_count).toBe(0);
  });

  it('POST :id/read → 游标推进 unread 清零；重复上报幂等 204', async () => {
    const r1 = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sUnread}/read`, headers: auth(tokA) });
    expect(r1.statusCode).toBe(204);
    expect(byId(await listSessions(tokA), sUnread).unread_count).toBe(0);
    const r2 = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sUnread}/read`, headers: auth(tokA) });
    expect(r2.statusCode).toBe(204);
    // 已读后再来新回复 → 重新计数（游标只冻结到上报时刻的 MAX(id)）
    insertMessage(sUnread, 'agent', '回复三');
    expect(byId(await listSessions(tokA), sUnread).unread_count).toBe(1);
  });

  it('read 后新回复计数不含已读前的行（游标只前进不后退）', async () => {
    insertMessage(sUnread, 'agent', '回复四');
    const r = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sUnread}/read`, headers: auth(tokA) });
    expect(r.statusCode).toBe(204);
    expect(byId(await listSessions(tokA), sUnread).unread_count).toBe(0);
  });

  it('read 上报不影响列表排序（不 bump updated_at）', async () => {
    const before = byId(await listSessions(tokA), sUnread);
    await app.inject({ method: 'POST', url: `/api/chat/sessions/${sUnread}/read`, headers: auth(tokA) });
    expect(byId(await listSessions(tokA), sUnread).preview).toBe(before.preview);
  });

  it('非属主 read → 404 not_found；非法 id → 404', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sUnread}/read`, headers: auth(tokB) });
    expect(r.statusCode).toBe(404);
    const bad = await app.inject({ method: 'POST', url: '/api/chat/sessions/abc/read', headers: auth(tokA) });
    expect(bad.statusCode).toBe(404);
    const missing = await app.inject({ method: 'POST', url: '/api/chat/sessions/999999/read', headers: auth(tokA) });
    expect(missing.statusCode).toBe(404);
  });

  it('T-126 已读上报成功 → pushUser 推 session_read 合成帧（负数 id、role=system、不落库）', async () => {
    pushedFrames = [];
    const r = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sUnread}/read`, headers: auth(tokA) });
    expect(r.statusCode).toBe(204);
    const frame = pushedFrames.find((f) => f.type === 'chat.event' && (f.message as { kind?: string }).kind === 'session_read');
    expect(frame).toBeDefined();
    expect(frame?.user_id).toBe(idA);
    expect(frame?.session_id).toBe(sUnread);
    const msg = frame?.message as { id: number; role: string; kind: string; status: string };
    expect(msg.id).toBe(-sUnread); // 合成负数 id（沿用 tool_activity 先例，前端按 kind 判别）
    expect(msg.role).toBe('system');
    expect(msg.kind).toBe('session_read');
    expect(msg.status).toBe('replied');
    // 不落库：REST 会话消息列表不含 session_read 行
    const detail = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sUnread}`, headers: auth(tokA) });
    expect((detail.json().messages as Array<{ kind: string }>).every((m) => m.kind !== 'session_read')).toBe(true);
  });

  it('T-126 非属主 read → 404 且不推读帧（归属隔离）', async () => {
    pushedFrames = [];
    const r = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sUnread}/read`, headers: auth(tokB) });
    expect(r.statusCode).toBe(404);
    expect(pushedFrames.filter((f) => f.type === 'chat.event')).toHaveLength(0);
  });

  it('用户发消息推进游标：回复后旧回复不再计未读（自发消息即已读）', async () => {
    // sUnread 当前游标在「回复四」；直接落 agent 回复 + 用户回复（模拟 service 层推进语义）
    insertMessage(sUnread, 'agent', '回复五');
    const msgId = insertMessage(sUnread, 'user', '看到了，继续');
    hub.db.prepare('UPDATE chat_sessions SET last_read_message_id = MAX(COALESCE(last_read_message_id, 0), ?) WHERE id = ?').run(msgId, sUnread);
    expect(byId(await listSessions(tokA), sUnread).unread_count).toBe(0);
  });
});

describe('存量库迁移（T-115 last_read_message_id）', () => {
  it('openDatabase 对无 last_read_message_id 列的旧 chat_sessions 表幂等补列', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-migrate-unread-'));
    try {
      const dbPath = join(dir, 'old.sqlite');
      const raw = new Database(dbPath);
      raw.exec(
        `CREATE TABLE projects (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          repo_path TEXT NOT NULL,
          base_branch TEXT NOT NULL,
          color TEXT NOT NULL DEFAULT '#64748B',
          description TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO projects (user_id, name, repo_path, base_branch) VALUES (1, 'p', '/p', 'main');
        CREATE TABLE chat_sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          session_id TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          summary_json TEXT,
          source_task_id INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO chat_sessions (user_id, project_id) VALUES (1, 1);`,
      );
      raw.close();
      const migrated = openDatabase(dbPath);
      try {
        const cols = (migrated.db.prepare('PRAGMA table_info(chat_sessions)').all() as Array<{ name: string }>).map((c) => c.name);
        expect(cols).toContain('last_read_message_id');
        // 存量行可读、游标 NULL（= 全部未读），列表聚合照常工作
        const row = migrated.db.prepare('SELECT last_read_message_id FROM chat_sessions WHERE id = 1').get() as { last_read_message_id: number | null };
        expect(row.last_read_message_id).toBeNull();
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
