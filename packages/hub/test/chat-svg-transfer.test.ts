/**
 * 会话 SVG 围栏转存集成测试（「从对话生成」建任务链路，T-70）：
 * - chat-svg.materializeChatSvgUploads：提取/净化落盘、内容寻址去重、草稿→定稿文件名升级；
 * - POST /api/tasks（带 chat_session_id）：svg 围栏转任务附件（定稿 final-<消息id>.svg）、
 *   会话关闭、无 svg 会话行为不变；
 * - 合并总额 ≤20：定稿优先保留；
 * - assign 链路：dispatchNext 附件含 svg（TASK_ATTACHMENT_MIMES）、buildAssignPrompt 烘入
 *   【验收样例】块（定稿点名验收基线）；
 * - 下载安全：svg 附件 Content-Disposition=attachment + CSP sandbox（直接打开不执行脚本）；
 * - 沟通系统提示词第 5 条含 ```svg final 约定。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAgent, createProject, createUser, openDatabase, type HubDb } from '../src/db/index.js';
import { materializeChatSvgUploads } from '../src/services/chat-svg.js';
import * as chatService from '../src/services/chat-service.js';
import * as taskService from '../src/services/task-service.js';
import { buildAssignPrompt, dispatchNext, type AssignPayload } from '../src/services/task-service.js';
import { afterEach } from 'vitest';

const SECRET = 'svg-secret-svg-secret-svg-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let dataDir: string;
let dbDir: string;

const SVG_A = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect x="10" y="10" width="80" height="40" /></svg>';
const SVG_B = '<svg xmlns="http://www.w3.org/2000/svg"><text x="10" y="20">B</text></svg>';
const SVG_C = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="8" /></svg>';

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chat-svg-'));
  dataDir = join(dbDir, 'data');
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
});

let token: string;
let userId: number;
let projectId: number;
let agentId: number;

beforeAll(async () => {
  const email = 'svg-a@tp.test';
  hub.db
    .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
    .run(email, hashPassword('longenough1'), 'n', 'user', 'active');
  userId = (hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number }).id;
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'longenough1' } });
  token = r.json().token as string;
  const proj = createProject(hub.db, { user_id: userId, name: 'projSvg', repo_path: '/home/s/proj', base_branch: 'main' });
  projectId = proj.id;
  const agent = createAgent(hub.db, {
    user_id: userId, project_id: projectId, name: 'agentSvg', token_hash: 'h-svg', key_mask: 'm',
    allowed_workdirs: ['/home/s'], max_concurrency: 5,
  });
  agentId = agent.id;
});

const auth = { authorization: 'Bearer TOKEN' };

function newSession(): number {
  const res = chatService.createChatSessionForUser(hub.db, userId, projectId);
  if (!res.ok) throw new Error('session create failed');
  return res.session.id;
}

/** 直插一条 Agent 回复（绕过 WS 回合，聚焦转存链路） */
function insertAgentMessage(sessionId: number, content: string): number {
  const info = hub.db
    .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'agent', 'message', ?, 'replied')")
    .run(sessionId, content);
  return Number(info.lastInsertRowid);
}

async function createTaskFromSession(sessionId: number): Promise<{ publicId: string; taskId: number }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    headers: { ...auth, authorization: `Bearer ${token}` },
    payload: { project_id: projectId, title: '从对话生成', description: '描述', chat_session_id: sessionId },
  });
  expect(r.statusCode).toBe(201);
  const publicId = r.json().task.public_id as string;
  const taskId = (hub.db.prepare('SELECT id FROM tasks WHERE public_id = ?').get(publicId) as { id: number }).id;
  return { publicId, taskId };
}

function artifactsOf(taskId: number): Array<{ id: number; filename: string; mime_type: string; kind: string }> {
  return hub.db
    .prepare('SELECT id, filename, mime_type, kind FROM artifacts WHERE task_id = ? ORDER BY id ASC')
    .all(taskId) as Array<{ id: number; filename: string; mime_type: string; kind: string }>;
}

/** 用例隔离：清残留 uploads 行（materialize 单测不建任务，行会跨用例串内容寻址去重）；
 *  未终态任务置 cancelled（防后续 dispatchNext 捞到前序用例的 pending 任务） */
afterEach(() => {
  hub.db.prepare('DELETE FROM uploads').run();
  hub.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending', 'assigned')").run();
});

describe('materializeChatSvgUploads（单元：落盘/去重/文件名升级）', () => {
  it('按消息序提取全部围栏 → uploads 行（mime=svg、文件名带消息序号、定稿 final-前缀）+ 内容寻址落盘', async () => {
    const sid = newSession();
    const m1 = insertAgentMessage(sid, `草稿：\n\`\`\`svg\n${SVG_A}\n\`\`\``);
    const m2 = insertAgentMessage(sid, `定稿如下：\n\`\`\`svg final\n${SVG_B}\n\`\`\``);
    const out = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ final: false });
    expect(out[1]).toMatchObject({ final: true });
    const rows = out.map((o) => hub.db.prepare('SELECT filename, mime_type, storage_path, size FROM uploads WHERE id = ?').get(o.id) as Record<string, unknown>);
    expect(rows[0]).toMatchObject({ filename: `svg-${m1}.svg`, mime_type: 'image/svg+xml' });
    expect(rows[1]).toMatchObject({ filename: `final-${m2}.svg`, mime_type: 'image/svg+xml' });
    expect(existsSync(join(dataDir, rows[0]!.storage_path as string))).toBe(true);
    expect(readFileSync(join(dataDir, rows[1]!.storage_path as string), 'utf8')).toBe(SVG_B);
  });

  it('同消息多张定稿：文件名带出现序后缀；同内容去重复用行', async () => {
    const sid = newSession();
    const m = insertAgentMessage(sid, `\`\`\`svg final\n${SVG_A}\n\`\`\`\n\`\`\`svg final\n${SVG_B}\n\`\`\`\n\`\`\`svg final\n${SVG_A}\n\`\`\``);
    const out = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    expect(out).toHaveLength(3);
    const names = out.map((o) => (hub.db.prepare('SELECT filename FROM uploads WHERE id = ?').get(o.id) as { filename: string }).filename);
    expect(names[0]).toBe(`final-${m}.svg`);
    expect(names[1]).toBe(`final-${m}-2.svg`);
    expect(out[2]!.id).toBe(out[0]!.id); // 同内容复用
    expect(names[2]).toBe(`final-${m}.svg`);
  });

  it('同内容先草稿后定稿 → 复用行且文件名升级为定稿名', async () => {
    const sid = newSession();
    insertAgentMessage(sid, `\`\`\`svg\n${SVG_C}\n\`\`\``);
    insertAgentMessage(sid, `\`\`\`svg final\n${SVG_C}\n\`\`\``);
    const out = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    expect(out).toHaveLength(2);
    expect(out[0]!.id).toBe(out[1]!.id);
    const row = hub.db.prepare('SELECT filename FROM uploads WHERE id = ?').get(out[0]!.id) as { filename: string };
    expect(row.filename).toMatch(/^final-\d+\.svg$/);
  });

  it('重复执行幂等（同人同内容不重复建行）', async () => {
    const sid = newSession();
    insertAgentMessage(sid, `\`\`\`svg final\n${SVG_B}\n\`\`\``);
    const first = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    const second = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    expect(second).toHaveLength(1);
    expect(second[0]!.id).toBe(first[0]!.id);
  });

  it('用户消息中的 svg 围栏不提取（仅 Agent 回复）；无围栏会话返回空', async () => {
    const sid = newSession();
    hub.db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', ?, 'replied')")
      .run(sid, `\`\`\`svg final\n${SVG_A}\n\`\`\``);
    expect(await materializeChatSvgUploads(hub.db, dataDir, userId, sid)).toHaveLength(0);
    const sid2 = newSession();
    insertAgentMessage(sid2, '纯文本回复');
    expect(await materializeChatSvgUploads(hub.db, dataDir, userId, sid2)).toHaveLength(0);
  });
});

describe('POST /api/tasks（带 chat_session_id）转存链路', () => {
  it('混合 final/普通 svg 会话 → 附件齐全、定稿标识正确（final-<消息>.svg）、会话保持 active 伴随频道', async () => {
    const sid = newSession();
    const m1 = insertAgentMessage(sid, `草稿A：\n\`\`\`svg\n${SVG_A}\n\`\`\``);
    const m2 = insertAgentMessage(sid, `定稿：\n\`\`\`svg final\n${SVG_B}\n\`\`\``);
    const { taskId } = await createTaskFromSession(sid);
    const arts = artifactsOf(taskId);
    expect(arts.map((a) => a.filename).sort()).toEqual([`final-${m2}.svg`, `svg-${m1}.svg`].sort());
    expect(arts.every((a) => a.mime_type === 'image/svg+xml' && a.kind === 'screenshot')).toBe(true);
    // 会话生命周期不变：建任务即关闭
    expect((hub.db.prepare('SELECT status FROM chat_sessions WHERE id = ?').get(sid) as { status: string }).status).toBe('active');
    // uploads 行已转写删除
    const leftover = hub.db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE user_id = ?').get(userId) as { n: number };
    expect(leftover.n).toBe(0);
  });

  it('无 svg 会话行为不变（无 svg 附件产生）', async () => {
    const sid = newSession();
    insertAgentMessage(sid, '纯文本讨论');
    const { taskId } = await createTaskFromSession(sid);
    expect(artifactsOf(taskId).filter((a) => a.mime_type === 'image/svg+xml')).toHaveLength(0);
  });

  it('合并总额 ≤20：超限时截断且定稿验收样例优先保留', async () => {
    const sid = newSession();
    // 22 张互不相同草稿（每条消息一张，内容拼 id 保证 sha 不同）+ 2 张定稿
    for (let i = 0; i < 22; i += 1) {
      const unique = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="${10 + i}" height="10"/></svg>`;
      insertAgentMessage(sid, `\`\`\`svg\n${unique}\n\`\`\``);
    }
    insertAgentMessage(sid, `\`\`\`svg final\n${SVG_B}\n\`\`\``);
    insertAgentMessage(sid, `\`\`\`svg final\n${SVG_C}\n\`\`\``);
    const { taskId } = await createTaskFromSession(sid);
    const arts = artifactsOf(taskId);
    expect(arts).toHaveLength(20);
    const finals = arts.filter((a) => /^final-\d+\.svg$/.test(a.filename));
    expect(finals).toHaveLength(2); // 定稿全部保留（截断只吃草稿尾段）
  });

  it('svg 附件下载：disposition=attachment + CSP sandbox + Content-Type=svg（直接打开不执行脚本）', async () => {
    const sid = newSession();
    insertAgentMessage(sid, `\`\`\`svg final\n${SVG_B}\n\`\`\``);
    const { taskId } = await createTaskFromSession(sid);
    const art = artifactsOf(taskId)[0]!;
    const r = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${art.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('image/svg+xml');
    expect(String(r.headers['content-disposition'])).toContain('attachment');
    expect(r.headers['content-security-policy']).toBe('sandbox');
    expect(r.body).toBe(SVG_B);
  });
});

describe('assign 链路（Agent 可读性）', () => {
  it('dispatchNext 附件含 svg（TASK_ATTACHMENT_MIMES）；buildAssignPrompt 烘入【验收样例】块', async () => {
    const sid = newSession();
    const m1 = insertAgentMessage(sid, `\`\`\`svg\n${SVG_A}\n\`\`\``);
    const m2 = insertAgentMessage(sid, `\`\`\`svg final\n${SVG_B}\n\`\`\``);
    const { taskId } = await createTaskFromSession(sid);
    const payload = dispatchNext(hub.db, agentId) as AssignPayload | null;
    expect(payload).not.toBeNull();
    const svgAttachments = payload!.attachments?.filter((a) => a.mime_type === 'image/svg+xml') ?? [];
    expect(svgAttachments.map((a) => a.filename).sort()).toEqual([`final-${m2}.svg`, `svg-${m1}.svg`].sort());

    const task = hub.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown>;
    const prompt = buildAssignPrompt(hub.db, task as never);
    expect(prompt).toContain('【验收样例 · 需求沟通定稿图转存】');
    expect(prompt).toContain(`final-${m2}.svg`);
    expect(prompt).toContain(`svg-${m1}.svg`);
    expect(prompt).toContain('验收基线');
    // dispatchNext 副作用已指派该任务 → 清理状态避免影响后续用例
    hub.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(taskId);
  });

  it('无 svg 附件任务的 prompt 不含验收样例块（行为不变）', async () => {
    const sid = newSession();
    insertAgentMessage(sid, '纯文本');
    const { taskId } = await createTaskFromSession(sid);
    const task = hub.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown>;
    expect(buildAssignPrompt(hub.db, task as never)).not.toContain('【验收样例');
    hub.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(taskId);
  });
});

describe('沟通系统提示词约定', () => {
  it('buildChatTurnPrompt 首轮角色块第 5 条含 ```svg final 定稿约定', () => {
    const session = hub.db.prepare('SELECT * FROM chat_sessions WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId) as Record<string, unknown>;
    const prompt = chatService.buildChatTurnPrompt(hub.db, session as never, '你好', null);
    expect(prompt).toContain('```svg final');
    expect(prompt).toContain('定稿');
    expect(prompt).toContain('验收样例');
  });
});
