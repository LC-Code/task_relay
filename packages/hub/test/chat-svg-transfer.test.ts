/**
 * 会话 SVG 围栏转存集成测试（「从对话生成」建任务链路，T-70）：
 * - chat-svg.materializeChatSvgUploads：提取/净化落盘、内容寻址去重、草稿→定稿文件名升级；
 * - POST /api/tasks（带 chat_session_id）：svg 围栏转任务附件（定稿 final-<消息id>.svg）、
 *   会话关闭、无 svg 会话行为不变；
 * - 合并总额 ≤20：定稿优先保留；
 * - assign 链路：dispatchNext 附件含 svg（TASK_ATTACHMENT_MIMES）且过滤草稿/降级旧定稿、
 *   buildAssignPrompt 烘入【验收样例】块（仅每方面最新定稿点名验收基线）；
 * - 单定稿约束（T-111）：按方面分组取最新，旧定稿降级 old-final-*；不同方面共存；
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
const SVG_D = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0 L10 10" stroke="black" /></svg>';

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

  it('同消息多张定稿（同默认方面）：仅最新定稿保 final 名，其余降级 old-final；同内容去重复用行', async () => {
    const sid = newSession();
    const m = insertAgentMessage(sid, `\`\`\`svg final\n${SVG_A}\n\`\`\`\n\`\`\`svg final\n${SVG_B}\n\`\`\`\n\`\`\`svg final\n${SVG_A}\n\`\`\``);
    const out = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    expect(out).toHaveLength(3);
    const names = out.map((o) => (hub.db.prepare('SELECT filename FROM uploads WHERE id = ?').get(o.id) as { filename: string }).filename);
    // 默认方面单定稿：最新出现（第 3 围栏，复用第 1 行）为定稿；第 2 围栏行被降级
    expect(names[0]).toBe(`final-${m}.svg`);
    expect(names[1]).toBe(`old-final-${m}-2.svg`);
    expect(out[0]!.final).toBe(true);
    expect(out[1]!.final).toBe(false);
    expect(out[2]!.id).toBe(out[0]!.id); // 同内容复用
    expect(names[2]).toBe(`final-${m}.svg`);
    expect(out[2]!.final).toBe(true);
  });

  it('同方面重新定稿：旧定稿行降级 old-final-<消息id>.svg 且返回 final=false', async () => {
    const sid = newSession();
    const m1 = insertAgentMessage(sid, `\`\`\`svg final 布局\n${SVG_A}\n\`\`\``);
    const m2 = insertAgentMessage(sid, `\`\`\`svg final 布局\n${SVG_B}\n\`\`\``);
    const out = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    expect(out.map((o) => o.final)).toEqual([false, true]);
    const name1 = (hub.db.prepare('SELECT filename FROM uploads WHERE id = ?').get(out[0]!.id) as { filename: string }).filename;
    const name2 = (hub.db.prepare('SELECT filename FROM uploads WHERE id = ?').get(out[1]!.id) as { filename: string }).filename;
    expect(name1).toBe(`old-final-${m1}.svg`);
    expect(name2).toBe(`final-${m2}.svg`);
  });

  it('不同方面定稿共存：各保 final 名不互相降级；未带方面词归默认方面受单定稿约束', async () => {
    const sid = newSession();
    const m1 = insertAgentMessage(sid, `\`\`\`svg final 布局\n${SVG_A}\n\`\`\``);
    const m2 = insertAgentMessage(sid, `\`\`\`svg final 配色\n${SVG_B}\n\`\`\``);
    const m3 = insertAgentMessage(sid, `\`\`\`svg final\n${SVG_C}\n\`\`\``);
    const m4 = insertAgentMessage(sid, `\`\`\`svg final\n${SVG_D}\n\`\`\``);
    const out = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    // 布局(m1)/配色(m2) 共存；默认方面 m3 被 m4 取代降级
    expect(out.map((o) => o.final)).toEqual([true, true, false, true]);
    const names = out.map((o) => (hub.db.prepare('SELECT filename FROM uploads WHERE id = ?').get(o.id) as { filename: string }).filename);
    expect(names).toEqual([`final-${m1}.svg`, `final-${m2}.svg`, `old-final-${m3}.svg`, `final-${m4}.svg`]);
  });

  it('旧定稿内容同时是另一方面的最新定稿 → 不降级（该方面验收基线不丢）', async () => {
    const sid = newSession();
    const m1 = insertAgentMessage(sid, `\`\`\`svg final 布局\n${SVG_A}\n\`\`\``);
    const m2 = insertAgentMessage(sid, `\`\`\`svg final 配色\n${SVG_A}\n\`\`\``);
    const m3 = insertAgentMessage(sid, `\`\`\`svg final 布局\n${SVG_B}\n\`\`\``);
    const out = await materializeChatSvgUploads(hub.db, dataDir, userId, sid);
    // m1 行（SVG_A）布局方面被 m3 取代，但仍是配色方面(m2)最新定稿 → 保 final 名
    expect(out.map((o) => o.final)).toEqual([true, true, true]);
    const names = out.map((o) => (hub.db.prepare('SELECT filename FROM uploads WHERE id = ?').get(o.id) as { filename: string }).filename);
    expect(out[1]!.id).toBe(out[0]!.id); // SVG_A 同内容复用行（m1/m2 两围栏）
    expect(names[0]).toBe(`final-${m1}.svg`);
    expect(names[1]).toBe(names[0]);
    expect(names[2]).toBe(`final-${m3}.svg`);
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
    insertAgentMessage(sid, `\`\`\`svg final 布局\n${SVG_B}\n\`\`\``);
    insertAgentMessage(sid, `\`\`\`svg final 配色\n${SVG_C}\n\`\`\``);
    const { taskId } = await createTaskFromSession(sid);
    const arts = artifactsOf(taskId);
    expect(arts).toHaveLength(20);
    const finals = arts.filter((a) => /^final-\d+\.svg$/.test(a.filename));
    expect(finals).toHaveLength(2); // 两方面定稿全部保留（截断只吃草稿尾段）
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
  it('dispatchNext 附件只含当前定稿 svg（草稿过滤）；buildAssignPrompt 验收块只列定稿', async () => {
    const sid = newSession();
    const m1 = insertAgentMessage(sid, `\`\`\`svg\n${SVG_A}\n\`\`\``);
    const m2 = insertAgentMessage(sid, `\`\`\`svg final\n${SVG_B}\n\`\`\``);
    const { taskId } = await createTaskFromSession(sid);
    const payload = dispatchNext(hub.db, agentId) as AssignPayload | null;
    expect(payload).not.toBeNull();
    const svgAttachments = payload!.attachments?.filter((a) => a.mime_type === 'image/svg+xml') ?? [];
    // 草稿（svg-<消息id>.svg）不进执行上下文；当前定稿照常下发
    expect(svgAttachments.map((a) => a.filename)).toEqual([`final-${m2}.svg`]);
    expect(payload!.attachments?.some((a) => a.filename === `svg-${m1}.svg`)).toBe(false);

    const task = hub.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown>;
    const prompt = buildAssignPrompt(hub.db, task as never);
    expect(prompt).toContain('【验收样例 · 需求沟通定稿图转存】');
    expect(prompt).toContain(`final-${m2}.svg`);
    // 草稿不列举（不在执行上下文，列出即误导）
    expect(prompt).not.toContain(`svg-${m1}.svg`);
    expect(prompt).toContain('验收基线');
    // dispatchNext 副作用已指派该任务 → 清理状态避免影响后续用例
    hub.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(taskId);
  });

  it('重新定稿场景：assign 附件与验收块只含每方面最新定稿（草稿/降级旧定稿均排除）', async () => {
    const sid = newSession();
    const m1 = insertAgentMessage(sid, `\`\`\`svg final 布局\n${SVG_A}\n\`\`\``);
    const m2 = insertAgentMessage(sid, `\`\`\`svg\n${SVG_D}\n\`\`\``); // 草稿（独立内容，不被复用吞名）
    const m3 = insertAgentMessage(sid, `\`\`\`svg final 布局\n${SVG_B}\n\`\`\``);
    const m4 = insertAgentMessage(sid, `\`\`\`svg final 配色\n${SVG_C}\n\`\`\``);
    const { taskId, publicId } = await createTaskFromSession(sid);
    // 侧边栏全量：附件区保留全部 4 件（草稿与降级旧定稿供人回溯）
    const arts = artifactsOf(taskId);
    expect(arts.map((a) => a.filename).sort()).toEqual(
      [`final-${m3}.svg`, `final-${m4}.svg`, `old-final-${m1}.svg`, `svg-${m2}.svg`].sort(),
    );
    // 用户上传截图保留在执行上下文（显式 image_ids 通道）
    const png = hub.db
      .prepare('INSERT INTO uploads (user_id, filename, mime_type, size, storage_path, sha256) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, 'shot.png', 'image/png', 3, 'uploads/x/shot.png', 'sha-png-1');
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { ...auth, authorization: `Bearer ${token}` },
      payload: { project_id: projectId, title: '带截图', description: '描述', image_ids: [Number(png.lastInsertRowid)] },
    });
    expect(r.statusCode).toBe(201);
    const pngPublicId = r.json().task.public_id as string;
    // 并发额度 5：两次 dispatch 依次派 svg 会话任务（创建序在前）与截图任务
    const svgPayload = dispatchNext(hub.db, agentId) as AssignPayload | null;
    expect(svgPayload?.task_id).toBe(publicId);
    const svgNames = (svgPayload!.attachments ?? []).map((a) => a.filename).sort();
    expect(svgNames).toEqual([`final-${m3}.svg`, `final-${m4}.svg`].sort());
    const svgTask = hub.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown>;
    const prompt = buildAssignPrompt(hub.db, svgTask as never);
    expect(prompt).toContain(`final-${m3}.svg`);
    expect(prompt).toContain(`final-${m4}.svg`);
    expect(prompt).not.toContain(`old-final-${m1}.svg`);
    expect(prompt).not.toContain(`svg-${m2}.svg`);
    const pngPayload = dispatchNext(hub.db, agentId) as AssignPayload | null;
    expect(pngPayload?.task_id).toBe(pngPublicId);
    expect((pngPayload!.attachments ?? []).map((a) => a.filename)).toContain('shot.png');
    hub.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE public_id IN (?, ?)").run(publicId, pngPublicId);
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
  it('buildChatTurnPrompt 首轮角色块含定稿纪律：先询问确认 + 方面词 + 单定稿覆盖', () => {
    const session = hub.db.prepare('SELECT * FROM chat_sessions WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId) as Record<string, unknown>;
    const prompt = chatService.buildChatTurnPrompt(hub.db, session as never, '你好', null);
    expect(prompt).toContain('```svg final');
    expect(prompt).toContain('定稿');
    expect(prompt).toContain('验收样例');
    // T-111 纪律：定稿判定权在用户（先询问确认）、方面词约定、单方面最新定稿覆盖
    expect(prompt).toContain('询问用户确认');
    expect(prompt).toContain('方面词');
    expect(prompt).toContain('旧定稿自动降级');
  });
});
