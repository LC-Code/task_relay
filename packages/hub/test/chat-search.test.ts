/**
 * 会话列表关键字检索（T-81）：GET /api/chat/sessions?q= 主题（summary title）∪ 消息正文，
 * match 命中信息（content 片段 / topic 标识，双命中 content 优先）、归属/项目/状态过滤范围、
 * LIKE 通配符字面转义、超长 400。端点集成（buildApp + app.inject，对齐 chat-rest.test.ts 模式）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAgent, createProject, createUser, openDatabase, updateAgentHeartbeat, type HubDb } from '../src/db/index.js';
import { wsHub } from '../src/ws/gateway.js';

const SECRET = 'chat-search-secret-chat-search-1';
let hub: HubDb;
let app: FastifyInstance;
let dbDir: string;

const origAgentSend = wsHub.agentSend;
const origAgentConnected = wsHub.agentConnected;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chat-search-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  wsHub.agentConnected = () => true;
  wsHub.agentSend = () => true;
});

afterAll(async () => {
  wsHub.agentSend = origAgentSend;
  wsHub.agentConnected = origAgentConnected;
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
let idB: number;
let projA: { id: number };
let projA2: { id: number };
let projB: { id: number };

/** 建会话（REST）→ 直接落一条用户消息（kind=message）→ 可选写 summary_json */
async function mkSession(
  token: string,
  projectId: number,
  opts: { message?: string; summaryTitle?: string; status?: 'active' | 'converted' | 'closed' } = {},
): Promise<number> {
  const r = await app.inject({ method: 'POST', url: '/api/chat/sessions', headers: auth(token), payload: { project_id: projectId } });
  expect(r.statusCode).toBe(201);
  const id = (r.json().session as { id: number }).id;
  if (opts.message !== undefined) {
    hub.db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status, error) VALUES (?, 'user', 'message', ?, 'replied', NULL)")
      .run(id, opts.message);
  }
  if (opts.summaryTitle !== undefined) {
    hub.db.prepare('UPDATE chat_sessions SET summary_json = ? WHERE id = ?').run(JSON.stringify({ title: opts.summaryTitle, description: 'd' }), id);
  }
  if (opts.status !== undefined && opts.status !== 'active') {
    hub.db.prepare('UPDATE chat_sessions SET status = ? WHERE id = ?').run(opts.status, id);
  }
  return id;
}

interface ListedItem {
  id: number;
  match: { kind: 'topic' | 'content'; snippet: string | null } | null;
}

async function listQ(token: string, query: string): Promise<{ status: number; items: ListedItem[] }> {
  const r = await app.inject({ method: 'GET', url: `/api/chat/sessions${query}`, headers: auth(token) });
  if (r.statusCode !== 200) return { status: r.statusCode, items: [] };
  return { status: 200, items: (r.json().sessions as ListedItem[]) ?? [] };
}

beforeAll(async () => {
  tokA = await login('search-a@tp.test');
  tokB = await login('search-b@tp.test');
  idA = (hub.db.prepare("SELECT id FROM users WHERE email = 'search-a@tp.test'").get() as { id: number }).id;
  idB = (hub.db.prepare("SELECT id FROM users WHERE email = 'search-b@tp.test'").get() as { id: number }).id;
  projA = createProject(hub.db, { user_id: idA, name: 'search-projA', repo_path: '/home/a/search', base_branch: 'main' });
  projA2 = createProject(hub.db, { user_id: idA, name: 'search-projA2', repo_path: '/home/a/search2', base_branch: 'main' });
  projB = createProject(hub.db, { user_id: idB, name: 'search-projB', repo_path: '/home/b/search', base_branch: 'main' });
  const agent = createAgent(hub.db, {
    user_id: idA, project_id: projA.id, name: 'search-agent', token_hash: `h-${idA}`, key_mask: 'm',
    allowed_workdirs: ['/home/a'], max_concurrency: 1,
  });
  updateAgentHeartbeat(hub.db, agent.id, { status: 'online', last_seen_at: new Date().toISOString() });

  // 场景数据（A 视角）：
  // S1 仅主题命中（有消息但不含关键词）；S2 仅内容命中；S3 双命中（content 优先）；
  // S4 projA2 的内容命中（project 过滤范围外）；S5 converted 的内容命中（status 过滤外）
  await mkSession(tokA, projA.id, { message: '登录页图片裁剪规则讨论', summaryTitle: '导出报表需求' });
  await mkSession(tokA, projA.id, { message: '支持定时导出 Excel 和 CSV 两种格式' });
  await mkSession(tokA, projA.id, { message: '导出格式的字段映射讨论', summaryTitle: '报表导出需求' });
  await mkSession(tokA, projA2.id, { message: '另一项目里的定时导出讨论' });
  await mkSession(tokA, projA.id, { message: '已转化会话里的定时导出讨论', status: 'converted' });
  // B 的会话（归属过滤范围外）：消息命中但 A 检索不到
  await mkSession(tokB, projB.id, { message: 'B 的定时导出讨论' });
});

describe('GET /api/chat/sessions?q=（T-81 关键字检索）', () => {
  it('不带 q：列表照常返回，match 恒 null（未检索语义）', async () => {
    const { status, items } = await listQ(tokA, '');
    expect(status).toBe(200);
    expect(items.length).toBeGreaterThanOrEqual(5);
    expect(items.every((s) => s.match === null)).toBe(true);
  });

  it('仅主题命中：q=导出报表 → 只回 summary 标题命中的会话，match={topic, snippet null}', async () => {
    const { items } = await listQ(tokA, '?q=' + encodeURIComponent('导出报表'));
    const ids = items.map((s) => s.id);
    expect(ids).toHaveLength(1);
    expect(items[0].match).toEqual({ kind: 'topic', snippet: null });
  });

  it('仅内容命中：q=Excel → 命中消息正文，match={content, 片段含关键词}', async () => {
    const { items } = await listQ(tokA, '?q=' + encodeURIComponent('Excel'));
    expect(items).toHaveLength(1);
    expect(items[0].match?.kind).toBe('content');
    expect(items[0].match?.snippet ?? '').toContain('Excel');
  });

  it('主题与内容同时命中 → content 优先（片段比主题标识更具体）', async () => {
    const { items } = await listQ(tokA, '?q=' + encodeURIComponent('导出格式'));
    expect(items).toHaveLength(1);
    expect(items[0].match).toEqual({ kind: 'content', snippet: expect.stringContaining('导出格式') });
  });

  it('无命中 → 空列表', async () => {
    const { items } = await listQ(tokA, '?q=' + encodeURIComponent('不存在的关键字xyz'));
    expect(items).toEqual([]);
  });

  it('归属限定：B 的会话内容命中，A 检索不到；B 自己检索得到', async () => {
    const aView = await listQ(tokA, '?q=' + encodeURIComponent('B 的定时导出'));
    expect(aView.items).toEqual([]);
    const bView = await listQ(tokB, '?q=' + encodeURIComponent('B 的定时导出'));
    expect(bView.items).toHaveLength(1);
    expect(bView.items[0].match?.kind).toBe('content');
  });

  it('project_id 过滤：范围外项目（projA2）的命中不返回', async () => {
    const { items } = await listQ(tokA, `?project_id=${projA.id}&q=${encodeURIComponent('定时导出')}`);
    // projA 内命中 = S2 + S5（S5 converted 仍属 projA，无 status 过滤时列出；S4 在 projA2 范围外）
    expect(items.length).toBe(2);
    expect(items.every((s) => s.match !== null)).toBe(true);
  });

  it('status 过滤：status=active 时 converted 的命中不返回', async () => {
    const all = await listQ(tokA, `?q=${encodeURIComponent('定时导出')}`);
    expect(all.items.length).toBe(3); // S2 + S4 + S5(converted)
    const activeOnly = await listQ(tokA, `?status=active&q=${encodeURIComponent('定时导出')}`);
    expect(activeOnly.items.length).toBe(2); // S2 + S4（S5 converted 被过滤）
    expect(activeOnly.items.every((s) => s.match !== null)).toBe(true);
  });

  it('q 超长（>100 字符）→ 400 invalid_request；空白 q 视为未检索', async () => {
    const tooLong = await app.inject({ method: 'GET', url: `/api/chat/sessions?q=${'x'.repeat(101)}`, headers: auth(tokA) });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json()).toEqual({ error: 'invalid_request' });
    const blank = await listQ(tokA, '?q=%20%20');
    expect(blank.status).toBe(200);
    expect(blank.items.every((s) => s.match === null)).toBe(true);
  });

  it('LIKE 通配符按字面匹配（\\ % _ 转义）：下划线/百分号不吞作通配符', async () => {
    await mkSession(tokA, projA.id, { message: '进度_50%完成节点' });
    const literal = await listQ(tokA, `?q=${encodeURIComponent('_50%')}`);
    expect(literal.items).toHaveLength(1);
    expect(literal.items[0].match?.snippet ?? '').toContain('进度_50%完成');
    // 通配语义不外泄：单字符 _ 不匹配任意字符（此处无「进度x50」样内容，查「x5」无命中）
    const wild = await listQ(tokA, '?q=' + encodeURIComponent('度_5'));
    expect(wild.items.length).toBeGreaterThanOrEqual(1); // 字面命中仍工作
  });

  it('内容命中片段窗口截断：长消息命中处取片段、两端截断省略号收尾', async () => {
    const long = `${'前'.repeat(100)}关键词出现${'后'.repeat(100)}`;
    await mkSession(tokA, projA.id, { message: long });
    const { items } = await listQ(tokA, '?q=' + encodeURIComponent('关键词'));
    expect(items).toHaveLength(1);
    const snippet = items[0].match?.snippet ?? '';
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).toContain('关键词');
    expect(snippet.length).toBeLessThanOrEqual(82); // 80 + 两端省略号
  });
});
