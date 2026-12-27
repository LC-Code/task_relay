import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { CHAT_IMAGE_MAX_BYTES, CHAT_MESSAGE_CAP, CHAT_SESSION_CAP, CHAT_SESSION_PREVIEW_MAX, CHAT_TIMEOUT_S } from '@taskrelay/shared';
import {
  createAgent,
  createProject,
  createTask,
  createUser,
  getProject,
  openDatabase,
  updateAgentHeartbeat,
  type HubDb,
} from '../src/db/index.js';
import {
  buildAssignPrompt,
  createTaskForUser,
} from '../src/services/task-service.js';
import {
  buildChatContextBlock,
  buildChatTurnPrompt,
  buildSummarizePrompt,
  CHAT_LANGUAGE_REMINDER,
  closeChatSession,
  collectChatImageIds,
  createChatSessionForUser,
  createChatSessionWithFirstMessageForUser,
  expireStaleChatTurns,
  findOnlineChatAgent,
  getChatSessionRow,
  handleChatFail,
  handleChatReply,
  listChatSessionForUser,
  listChatSessionsForUser,
  parseChatAttachments,
  parseSummaryJson,
  postChatMessageForUser,
  requestChatSummaryForUser,
  resolveChatImageRefs,
  toChatMessageDTO,
  toChatSessionDTO,
} from '../src/services/chat-service.js';

let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-chat-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

function stack() {
  const u = createUser(db, { email: 'u@b.co', password_hash: 'h', name: 'u', role: 'user', status: 'active' });
  const other = createUser(db, { email: 'o@b.co', password_hash: 'h', name: 'o', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'proj-a', repo_path: '/home/u/proj', base_branch: 'main' });
  const agent = createAgent(db, {
    user_id: u.id, project_id: p.id, name: 'a1', token_hash: 'h1', key_mask: 'm',
    allowed_workdirs: ['/home/u'], max_concurrency: 1,
  });
  const otherAgent = createAgent(db, {
    user_id: other.id, project_id: p.id, name: 'a-other', token_hash: 'h2', key_mask: 'm2',
    allowed_workdirs: [], max_concurrency: 1,
  });
  return { u, other, p, agent, otherAgent };
}

function mkSession(userId: number, projectId: number): number {
  const info = db.prepare('INSERT INTO chat_sessions (user_id, project_id) VALUES (?, ?)').run(userId, projectId);
  return Number(info.lastInsertRowid);
}

/** 仓库直建任务行（followup_of 校验/源任务上下文测试用；public_id = T-<id>） */
function mkTask(userId: number, projectId: number, title: string): ReturnType<typeof createTask> {
  return createTask(db, {
    user_id: userId, project_id: projectId, title, description: null, priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: null, parent_source: null,
  });
}

/** 直接落一条消息行（绕过派发编排，测读取/回合处理用） */
function mkMessage(sessionId: number, role: string, kind: string, content: string, status = 'replied', ageSeconds = 0): number {
  const info = db
    .prepare(
      `INSERT INTO chat_messages (chat_session_id, role, kind, content, status, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now', ?))`,
    )
    .run(sessionId, role, kind, content, status, `-${ageSeconds} seconds`);
  return Number(info.lastInsertRowid);
}

/** 直接落一条带图消息行（attachments_json 元数据数组；转写/记录块测试用） */
function mkMessageWithImages(sessionId: number, role: string, content: string, attachments: Array<{ id: number; filename: string; mime_type: string; size: number }>): number {
  const info = db
    .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status, attachments_json) VALUES (?, ?, 'message', ?, 'replied', ?)")
    .run(sessionId, role, content, JSON.stringify(attachments));
  return Number(info.lastInsertRowid);
}

/** 直接落一行 uploads（预上传图片；聊天引用/完整转存测试用。sha256 随机防 UNIQUE 冲突） */
function mkUpload(userId: number, filename: string, mimeType: string, size: number): number {
  const sha = createHash('sha256').update(`${filename}:${size}:${Math.random()}`).digest('hex');
  const info = db
    .prepare('INSERT INTO uploads (user_id, filename, mime_type, size, storage_path, sha256) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, filename, mimeType, size, `uploads/${userId}/${sha}.png`, sha);
  return Number(info.lastInsertRowid);
}

describe('createChatSessionForUser', () => {
  it('创建会话：绑定属主与项目，初始 active、无 session/summary', () => {
    const { u, p } = stack();
    const res = createChatSessionForUser(db, u.id, p.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.session.user_id).toBe(u.id);
    expect(res.session.project_id).toBe(p.id);
    expect(res.session.status).toBe('active');
    expect(res.session.session_id).toBeNull();
    expect(res.session.summary_json).toBeNull();
  });

  it('项目不存在/他人项目 → project_not_found（404 语义）', () => {
    const { u, other, p } = stack();
    const p2 = createProject(db, { user_id: other.id, name: 'p2', repo_path: '/x', base_branch: 'main' });
    expect(createChatSessionForUser(db, u.id, 999).ok).toBe(false);
    expect(createChatSessionForUser(db, u.id, p2.id)).toEqual({ ok: false, code: 'project_not_found' });
  });

  it('活跃会话达上限 → chat_session_cap', () => {
    const { u, p } = stack();
    for (let i = 0; i < CHAT_SESSION_CAP; i += 1) {
      expect(createChatSessionForUser(db, u.id, p.id).ok).toBe(true);
    }
    expect(createChatSessionForUser(db, u.id, p.id)).toEqual({ ok: false, code: 'chat_session_cap' });
    // 关闭一个 → 释放名额
    closeChatSession(db, 1);
    expect(createChatSessionForUser(db, u.id, p.id).ok).toBe(true);
  });

  it('T-α 起 24h 懒回收已移除：超窗 active 会话不因新建被关闭（结束仅显式操作）', () => {
    const { u, p } = stack();
    const stale = mkSession(u.id, p.id);
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now', '-25 hours') WHERE id = ?").run(stale);
    const fresh = createChatSessionForUser(db, u.id, p.id);
    expect(fresh.ok).toBe(true);
    expect(getChatSessionRow(db, stale, u.id)?.status).toBe('active');
  });
});

describe('createChatSessionWithFirstMessageForUser（T-α 草稿态首条消息原子建会话）', () => {
  it('成功：单事务落会话 + 首条 pending 用户行 + 派发帧（首轮角色块/workdir/无 resume）', () => {
    const { u, p, agent } = stack();
    const res = createChatSessionWithFirstMessageForUser(db, u.id, p.id, '想加导出功能', agent.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.session.project_id).toBe(p.id);
    expect(res.session.status).toBe('active');
    expect(res.message.role).toBe('user');
    expect(res.message.status).toBe('pending');
    expect(res.message.content).toBe('想加导出功能');
    expect(res.dispatch.agentId).toBe(agent.id);
    const frame = res.dispatch.frame;
    expect(frame.type).toBe('chat_assign');
    expect(frame.chat_id).toBe(res.session.id);
    expect(frame.message_id).toBe(res.message.id);
    expect(frame.workdir).toBe('/home/u/proj');
    expect(frame.session_id).toBeUndefined();
    expect(String(frame.prompt)).toContain('【需求沟通 · 平台自动追加】');
    expect(String(frame.prompt)).toContain('想加导出功能');
  });

  it('带图首条消息：attachments 落库 + 帧 images 元数据 + prompt 烘【附带图片】', () => {
    const { u, p, agent } = stack();
    const up1 = mkUpload(u.id, 'a.png', 'image/png', 1024);
    const up2 = mkUpload(u.id, 'b.png', 'image/png', 2048);
    const res = createChatSessionWithFirstMessageForUser(db, u.id, p.id, '', agent.id, { imageIds: [up1, up2] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message.attachments_json).toBe(JSON.stringify([
      { id: up1, filename: 'a.png', mime_type: 'image/png', size: 1024 },
      { id: up2, filename: 'b.png', mime_type: 'image/png', size: 2048 },
    ]));
    expect(Array.isArray(frameImages(res.dispatch.frame))).toBe(true);
    expect((frameImages(res.dispatch.frame) as unknown[]).length).toBe(2);
    expect(String(res.dispatch.frame.prompt)).toContain('【附带图片】');
  });

  it('空文本且无图 → invalid_request；他人项目 → project_not_found（均零落库）', () => {
    const { u, other, p, agent } = stack();
    const before = sessionCount();
    expect(createChatSessionWithFirstMessageForUser(db, u.id, p.id, '  ', agent.id)).toEqual({ ok: false, code: 'invalid_request' });
    const p2 = createProject(db, { user_id: other.id, name: 'p2', repo_path: '/x', base_branch: 'main' });
    expect(createChatSessionWithFirstMessageForUser(db, u.id, p2.id, 'hi', agent.id)).toEqual({ ok: false, code: 'project_not_found' });
    expect(sessionCount()).toBe(before);
  });

  it('图片引用违例（他人上传 404 / 超 5MB 400）→ 不落库（零孤儿：会话与消息都不建）', () => {
    const { u, other, p, agent } = stack();
    const otherUp = mkUpload(other.id, '偷.png', 'image/png', 100);
    const bigUp = mkUpload(u.id, '大.png', 'image/png', CHAT_IMAGE_MAX_BYTES + 1);
    const before = sessionCount();
    expect(createChatSessionWithFirstMessageForUser(db, u.id, p.id, '带图', agent.id, { imageIds: [otherUp] })).toEqual({
      ok: false,
      code: 'upload_not_found',
    });
    expect(createChatSessionWithFirstMessageForUser(db, u.id, p.id, '带图', agent.id, { imageIds: [bigUp] })).toEqual({
      ok: false,
      code: 'image_too_large',
    });
    expect(sessionCount()).toBe(before);
  });

  it('followup_of 携带：归属校验 + source_task_id 落库 + 首轮 prompt 烘【源任务上下文】', () => {
    const { u, p, agent } = stack();
    const src = mkTask(u.id, p.id, '源任务');
    const res = createChatSessionWithFirstMessageForUser(db, u.id, p.id, '接续聊聊', agent.id, { followupOf: src.public_id });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(getChatSessionRow(db, res.session.id, u.id)?.source_task_id).toBe(src.id);
    expect(String(res.dispatch.frame.prompt)).toContain('【源任务上下文 · 自动生成】');
    expect(String(res.dispatch.frame.prompt)).toContain(src.public_id);
    // 他人任务 → source_not_found 零落库
    const before = sessionCount();
    const otherTask = mkTask(u.id + 1, p.id, '他人任务');
    expect(createChatSessionWithFirstMessageForUser(db, u.id, p.id, 'hi', agent.id, { followupOf: otherTask.public_id })).toEqual({
      ok: false,
      code: 'source_not_found',
    });
    expect(sessionCount()).toBe(before);
  });

  it('活跃会话达上限 → chat_session_cap（计数与旧路径同源）', () => {
    const { u, p, agent } = stack();
    for (let i = 0; i < CHAT_SESSION_CAP; i += 1) {
      const res = createChatSessionWithFirstMessageForUser(db, u.id, p.id, `msg-${i}`, agent.id);
      expect(res.ok).toBe(true);
    }
    const full = createChatSessionWithFirstMessageForUser(db, u.id, p.id, '超限', agent.id);
    expect(full).toEqual({ ok: false, code: 'chat_session_cap' });
  });

  it('旧路径不带消息（createChatSessionForUser）行为不变：仅建会话零消息', () => {
    const { u, p } = stack();
    const res = createChatSessionForUser(db, u.id, p.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const n = (db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ?').get(res.session.id) as { n: number }).n;
    expect(n).toBe(0);
  });

  function sessionCount(): number {
    return (db.prepare('SELECT COUNT(*) AS n FROM chat_sessions').get() as { n: number }).n;
  }

  function frameImages(frame: Record<string, unknown>): unknown {
    return frame.images;
  }
});

describe('findOnlineChatAgent / closeChatSession', () => {
  it('无在线 agent → null；置 online 后返回 agent id', () => {
    const { u, p, agent } = stack();
    expect(findOnlineChatAgent(db, p.id, u.id)).toBeNull();
    updateAgentHeartbeat(db, agent.id, { status: 'online', last_seen_at: new Date().toISOString() });
    expect(findOnlineChatAgent(db, p.id, u.id)).toBe(agent.id);
    // 他人项目查询不到
    expect(findOnlineChatAgent(db, p.id, 99999)).toBeNull();
  });

  it('closeChatSession：active → closed；重复关闭幂等', () => {
    const { u, p } = stack();
    const id = mkSession(u.id, p.id);
    closeChatSession(db, id);
    expect(getChatSessionRow(db, id, u.id)?.status).toBe('closed');
    closeChatSession(db, id); // 幂等
    expect(getChatSessionRow(db, id, u.id)?.status).toBe('closed');
  });
});

describe('postChatMessageForUser', () => {
  it('首轮：落 pending 用户行 + 派发帧含角色块/workdir/timeout/无 session_id', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const res = postChatMessageForUser(db, u.id, sid, '我想加一个导出功能', agent.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message.role).toBe('user');
    expect(res.message.status).toBe('pending');
    expect(res.dispatch.agentId).toBe(agent.id);
    const frame = res.dispatch.frame;
    expect(frame.type).toBe('chat_assign');
    expect(frame.chat_id).toBe(sid);
    expect(frame.message_id).toBe(res.message.id);
    expect(frame.workdir).toBe('/home/u/proj');
    expect(frame.timeout_s).toBe(CHAT_TIMEOUT_S);
    expect(frame.session_id).toBeUndefined();
    expect(String(frame.prompt)).toContain('【需求沟通 · 平台自动追加】');
    expect(String(frame.prompt)).toContain('proj-a');
    expect(String(frame.prompt)).toContain('我想加一个导出功能');
  });

  it('后续轮：会话已有 session_id → 帧携带 resume 且 prompt 为用户消息 + 语言提醒（无角色块）', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('cli-sess-1', sid);
    const res = postChatMessageForUser(db, u.id, sid, '第二问', agent.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.dispatch.frame.session_id).toBe('cli-sess-1');
    expect(res.dispatch.frame.prompt).toBe(`${CHAT_LANGUAGE_REMINDER}\n\n第二问`);
  });

  it('归属与状态守卫：他人/不存在会话 → not_found；closed → session_closed；pending 未消 → turn_in_progress', () => {
    const { u, other, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    expect(postChatMessageForUser(db, other.id, sid, 'x', agent.id)).toEqual({ ok: false, code: 'not_found' });
    expect(postChatMessageForUser(db, u.id, 99999, 'x', agent.id)).toEqual({ ok: false, code: 'not_found' });
    postChatMessageForUser(db, u.id, sid, '一', agent.id);
    expect(postChatMessageForUser(db, u.id, sid, '二', agent.id)).toEqual({ ok: false, code: 'turn_in_progress' });
    // 消解 pending（模拟回复）→ closed 会话拒发
    db.prepare("UPDATE chat_messages SET status = 'replied' WHERE chat_session_id = ?").run(sid);
    closeChatSession(db, sid);
    expect(postChatMessageForUser(db, u.id, sid, '三', agent.id)).toEqual({ ok: false, code: 'session_closed' });
  });

  it('消息条数达上限 → message_cap', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    // 铺满上限行（status=replied 不触 turn_in_progress；500 行 sqlite 可承受）
    const stmt = db.prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', 'm', 'replied')");
    const existing = (db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ?').get(sid) as { n: number }).n;
    for (let i = existing; i < CHAT_MESSAGE_CAP; i += 1) stmt.run(sid);
    expect(postChatMessageForUser(db, u.id, sid, '溢出', agent.id)).toEqual({ ok: false, code: 'message_cap' });
  });

  it('带图消息：attachments_json 落库 + 帧 images 元数据 + prompt【附带图片】说明 + 角色块 SVG 线框引导', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const up = mkUpload(u.id, 'shot.png', 'image/png', 1024);
    const res = postChatMessageForUser(db, u.id, sid, '照这个做', agent.id, [up, up]); // 去重
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message.role).toBe('user');
    expect(parseChatAttachments(res.message.attachments_json)).toEqual([{ id: up, filename: 'shot.png', mime_type: 'image/png', size: 1024 }]);
    const frame = res.dispatch.frame;
    expect(frame.images).toEqual([{ id: up, filename: 'shot.png', mime_type: 'image/png', size: 1024 }]);
    const prompt = String(frame.prompt);
    expect(prompt).toContain('【附带图片】');
    expect(prompt).toContain('shot.png');
    expect(prompt).toContain('1 张图片');
    expect(prompt).toContain('```svg'); // 角色块线框图引导
    expect(prompt).toContain('照这个做');
  });

  it('无图消息：帧不含 images 键、prompt 无【附带图片】；纯图消息（content 空）合法落库', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const plain = postChatMessageForUser(db, u.id, sid, '纯文本', agent.id);
    expect(plain.ok && plain.dispatch.frame.images).toBeUndefined();
    expect(plain.ok && String(plain.dispatch.frame.prompt)).not.toContain('【附带图片】');
    db.prepare("UPDATE chat_messages SET status = 'replied' WHERE chat_session_id = ?").run(sid);
    const up = mkUpload(u.id, 'only.png', 'image/png', 5);
    const imgOnly = postChatMessageForUser(db, u.id, sid, '', agent.id, [up]);
    expect(imgOnly.ok).toBe(true);
    if (!imgOnly.ok) return;
    expect(imgOnly.message.content).toBe('');
    expect(imgOnly.dispatch.frame.images).toHaveLength(1);
    expect(String(imgOnly.dispatch.frame.prompt)).toContain('only.png');
  });

  it('带图校验失败前置：他人上传/超限 → 错误码且消息不落库（防半途失败）', () => {
    const { u, other, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const otherUp = mkUpload(other.id, 'o.png', 'image/png', 10);
    expect(postChatMessageForUser(db, u.id, sid, 'x', agent.id, [otherUp])).toEqual({ ok: false, code: 'upload_not_found' });
    const big = mkUpload(u.id, 'big.png', 'image/png', CHAT_IMAGE_MAX_BYTES + 1);
    expect(postChatMessageForUser(db, u.id, sid, 'x', agent.id, [big])).toEqual({ ok: false, code: 'image_too_large' });
    expect((db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ?').get(sid) as { n: number }).n).toBe(0);
  });

  it('resume 轮带图：prompt = 【附带图片】说明 + 裸消息（无角色块，帧仍带 images）', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('cli-sess-1', sid);
    const up = mkUpload(u.id, 'a.png', 'image/png', 5);
    const res = postChatMessageForUser(db, u.id, sid, '第二问', agent.id, [up]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const prompt = String(res.dispatch.frame.prompt);
    expect(prompt).toContain('【附带图片】');
    expect(prompt).toContain('第二问');
    expect(prompt).not.toContain('【需求沟通 · 平台自动追加】');
    expect(res.dispatch.frame.session_id).toBe('cli-sess-1');
    expect(res.dispatch.frame.images).toHaveLength(1);
  });
});

describe('requestChatSummaryForUser', () => {
  it('无用户消息 → no_messages', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    expect(requestChatSummaryForUser(db, u.id, sid, agent.id)).toEqual({ ok: false, code: 'no_messages' });
  });

  it('有对话 → 落 summarize_request 元回合；帧不携带 session_id（总结为独立新会话）且 prompt 含转写', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('cli-sess-9', sid);
    mkMessage(sid, 'user', 'message', '我要导出报表');
    mkMessage(sid, 'agent', 'message', '好的，导出 CSV 还是 Excel？');
    const res = requestChatSummaryForUser(db, u.id, sid, agent.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.message.kind).toBe('summarize_request');
    expect(res.message.status).toBe('pending');
    expect(res.dispatch.frame.session_id).toBeUndefined();
    const prompt = String(res.dispatch.frame.prompt);
    expect(prompt).toContain('【对话总结 · 平台自动追加】');
    expect(prompt).toContain('[用户] 我要导出报表');
    expect(prompt).toContain('[Agent] 好的，导出 CSV 还是 Excel？');
  });

  it('pending 回合未消 → turn_in_progress', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', 'q');
    postChatMessageForUser(db, u.id, sid, 'q2', agent.id);
    expect(requestChatSummaryForUser(db, u.id, sid, agent.id)).toEqual({ ok: false, code: 'turn_in_progress' });
  });

  it('总结转写：带图消息注记文件名（buildSummarizePrompt 直测——纯图消息不为空行）', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessageWithImages(sid, 'user', '照这个布局', [{ id: 4, filename: 'layout.png', mime_type: 'image/png', size: 8 }]);
    mkMessageWithImages(sid, 'user', '', [{ id: 5, filename: 'only.png', mime_type: 'image/png', size: 8 }]);
    const prompt = buildSummarizePrompt(db, db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(sid) as never);
    expect(prompt).toContain('[用户] 照这个布局 （附图片：layout.png）');
    expect(prompt).toContain('[用户] （附图片：only.png）');
  });

  it('总结 prompt（T-109）：标题≤40字名词短语 + 描述 Markdown 五节（背景→目标→方式→范围→验收）', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', '导出报表');
    const prompt = buildSummarizePrompt(db, db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(sid) as never);
    // 标题收紧规格：≤40 字名词短语、概括「做了什么改动」
    expect(prompt).toContain('≤40 字');
    expect(prompt).toContain('名词短语');
    expect(prompt).toContain('做了什么改动');
    // 描述 Markdown 分节五段齐全（背景/问题 → 目标 → 解决方式 → 范围 → 验收标准）
    expect(prompt).toContain('Markdown');
    expect(prompt).toContain('### 背景/问题');
    expect(prompt).toContain('### 目标');
    expect(prompt).toContain('### 解决方式');
    expect(prompt).toContain('### 范围');
    expect(prompt).toContain('### 验收标准');
    // 旧规格不回归：JSON 单对象输出与标记行禁止仍在
    expect(prompt).toContain('只输出一个 JSON 对象');
    expect(prompt).toContain('TASK_RELAY_FILE');
  });
});

describe('handleChatReply', () => {
  it('常规回合并：落 agent 消息 + 用户行 replied + 会话 session_id 接续', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const post = postChatMessageForUser(db, u.id, sid, '问题', agent.id);
    if (!post.ok) throw new Error('post failed');
    const res = handleChatReply(
      db,
      { chat_id: sid, message_id: post.message.id, session_id: 'cli-new', result: '回答内容' },
      u.id,
      p.id,
    );
    expect(res.ok).toBe(true);
    // P1：返回落库消息行（gateway 据此推 chat.event）
    if (res.ok) expect(res.message).toMatchObject({ role: 'agent', kind: 'message', content: '回答内容', status: 'replied', error: null });
    const listed = listChatSessionForUser(db, u.id, sid);
    if (!listed.ok) throw new Error('list failed');
    expect(listed.messages.map((m) => [m.role, m.kind, m.status, m.content])).toEqual([
      ['user', 'message', 'replied', '问题'],
      ['agent', 'message', 'replied', '回答内容'],
    ]);
    expect(listed.session.session_id).toBe('cli-new');
  });

  it('总结回合并（解析成功）：落 summary 行 + summary_json；不更新会话 session_id', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', '需求X');
    const req = requestChatSummaryForUser(db, u.id, sid, agent.id);
    if (!req.ok) throw new Error('summary request failed');
    const res = handleChatReply(
      db,
      { chat_id: sid, message_id: req.message.id, session_id: 'cli-sum', result: '{"title": "任务X", "description": "描述X"}' },
      u.id,
      p.id,
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.message).toMatchObject({ role: 'system', kind: 'summary', status: 'replied' });
    const row = getChatSessionRow(db, sid, u.id);
    expect(row?.summary_json).toBe(JSON.stringify({ title: '任务X', description: '描述X' }));
    expect(row?.session_id).toBeNull(); // 总结为独立会话，不回写聊天接续 id
    const listed = listChatSessionForUser(db, u.id, sid);
    if (!listed.ok) throw new Error('list failed');
    const summaryRow = listed.messages.find((m) => m.kind === 'summary');
    expect(summaryRow?.role).toBe('system');
    expect(summaryRow?.status).toBe('replied');
  });

  it('总结回合并（解析失败）：请求行 failed=parse_failed，summary_json 保持 null', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', '需求X');
    const req = requestChatSummaryForUser(db, u.id, sid, agent.id);
    if (!req.ok) throw new Error('summary request failed');
    const res = handleChatReply(db, { chat_id: sid, message_id: req.message.id, session_id: 's', result: '这不是 JSON' }, u.id, p.id);
    // 解析失败载荷 = failed 请求行（chat.event 推送让面板即时浮出错误）
    if (res.ok) expect(res.message).toMatchObject({ id: req.message.id, kind: 'summarize_request', status: 'failed', error: 'parse_failed' });
    const listed = listChatSessionForUser(db, u.id, sid);
    if (!listed.ok) throw new Error('list failed');
    const reqRow = listed.messages.find((m) => m.kind === 'summarize_request');
    expect(reqRow?.status).toBe('failed');
    expect(reqRow?.error).toBe('parse_failed');
    expect(getChatSessionRow(db, sid, u.id)?.summary_json).toBeNull();
  });

  it('归属不符/回合已消解 → not_found（stale 帧忽略）', () => {
    const { u, p, agent, otherAgent } = stack();
    const sid = mkSession(u.id, p.id);
    const post = postChatMessageForUser(db, u.id, sid, 'q', agent.id);
    if (!post.ok) throw new Error('post failed');
    // 他人 agent（跨用户）→ not_found
    expect(handleChatReply(db, { chat_id: sid, message_id: post.message.id, session_id: 's', result: 'r' }, otherAgent.user_id, otherAgent.project_id)).toEqual({
      ok: false,
      code: 'not_found',
    });
    // 同一用户但项目不符（agent.project_id 不匹配会话项目）→ not_found
    expect(handleChatReply(db, { chat_id: sid, message_id: post.message.id, session_id: 's', result: 'r' }, u.id, p.id + 1000)).toEqual({
      ok: false,
      code: 'not_found',
    });
    // stale：回合已 replied 再回 → stale（会话归属正确但回合已消解；gateway 降为 info 日志）
    handleChatReply(db, { chat_id: sid, message_id: post.message.id, session_id: 's', result: 'r' }, u.id, p.id);
    expect(handleChatReply(db, { chat_id: sid, message_id: post.message.id, session_id: 's', result: 'r2' }, u.id, p.id)).toEqual({
      ok: false,
      code: 'stale',
    });
    expect(handleChatFail(db, { chat_id: sid, message_id: post.message.id, reason: 'timeout' }, u.id, p.id)).toEqual({
      ok: false,
      code: 'stale',
    });
  });

  /* ---------- T-125 对话 token 上报：model_usage 落库 ---------- */

  function usageOf(messageId: number): string | null {
    const row = db.prepare('SELECT model_usage_json FROM chat_messages WHERE id = ?').get(messageId) as {
      model_usage_json: string | null;
    };
    return row.model_usage_json;
  }

  it('常规回合并携 model_usage → agent 行 model_usage_json 落库（旧帧不携 → NULL 兼容）', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const usage = { 'claude-x': { inputTokens: 100, outputTokens: 50 } };
    const post1 = postChatMessageForUser(db, u.id, sid, '问题1', agent.id);
    if (!post1.ok) throw new Error('post failed');
    const res1 = handleChatReply(
      db,
      { chat_id: sid, message_id: post1.message.id, session_id: 'cli-1', result: '回答1', model_usage: usage },
      u.id,
      p.id,
    );
    expect(res1.ok).toBe(true);
    if (res1.ok) expect(usageOf(res1.message.id)).toBe(JSON.stringify(usage));
    // 协议兼容：不带 model_usage 的旧 chat_reply 帧全链路不报错 → 落 NULL
    const post2 = postChatMessageForUser(db, u.id, sid, '问题2', agent.id);
    if (!post2.ok) throw new Error('post failed');
    const res2 = handleChatReply(db, { chat_id: sid, message_id: post2.message.id, session_id: 'cli-1', result: '回答2' }, u.id, p.id);
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(usageOf(res2.message.id)).toBeNull();
  });

  it('非法 model_usage（数组/字符串）→ 防御落 NULL 不造数', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const post = postChatMessageForUser(db, u.id, sid, 'q', agent.id);
    if (!post.ok) throw new Error('post failed');
    const res = handleChatReply(
      db,
      { chat_id: sid, message_id: post.message.id, session_id: 's', result: 'r', model_usage: [1, 2] as unknown as Record<string, unknown> },
      u.id,
      p.id,
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(usageOf(res.message.id)).toBeNull();
  });

  it('提问回合并携 model_usage → usage 记 question 主载荷行（叙述行不双计）', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const usage = { 'claude-x': { inputTokens: 30 } };
    const post = postChatMessageForUser(db, u.id, sid, 'q', agent.id);
    if (!post.ok) throw new Error('post failed');
    const res = handleChatReply(
      db,
      { chat_id: sid, message_id: post.message.id, session_id: 's', result: '叙述行\nTASK_RELAY_ASK: 选哪个？', question: '选哪个？', options: ['甲', '乙'], model_usage: usage },
      u.id,
      p.id,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // message=question 行携 usage；extra 叙述行 NULL（一回合一次执行只记一行）
    expect(res.message.kind).toBe('question');
    expect(usageOf(res.message.id)).toBe(JSON.stringify(usage));
    for (const extra of res.extra ?? []) expect(usageOf(extra.id)).toBeNull();
  });

  it('总结回合并携 model_usage → summary 行落库；解析失败回合 usage 随请求行落库（不丢账）', () => {
    const { u, p, agent } = stack();
    const usage = { 'claude-x': { inputTokens: 20 } };
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', '需求X');
    const req = requestChatSummaryForUser(db, u.id, sid, agent.id);
    if (!req.ok) throw new Error('summary request failed');
    const res = handleChatReply(
      db,
      { chat_id: sid, message_id: req.message.id, session_id: 'cli-sum', result: '{"title": "T", "description": "D"}', model_usage: usage },
      u.id,
      p.id,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.kind).toBe('summary');
      expect(usageOf(res.message.id)).toBe(JSON.stringify(usage));
    }
    // 解析失败：token 已消耗 → 随 failed 请求行落库
    const req2 = requestChatSummaryForUser(db, u.id, sid, agent.id);
    if (!req2.ok) throw new Error('summary request failed');
    const res2 = handleChatReply(
      db,
      { chat_id: sid, message_id: req2.message.id, session_id: 's', result: '不是 JSON', model_usage: usage },
      u.id,
      p.id,
    );
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(usageOf(res2.message.id)).toBe(JSON.stringify(usage));
  });
});

describe('handleChatFail', () => {
  it('置 failed（error=reason[:detail]）；常规回合 executor_error 清空 session_id 自愈', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('cli-old', sid);
    const post = postChatMessageForUser(db, u.id, sid, 'q', agent.id);
    if (!post.ok) throw new Error('post failed');
    const res = handleChatFail(db, { chat_id: sid, message_id: post.message.id, reason: 'executor_error', detail: 'boom' }, u.id, p.id);
    // P1：返回 failed 回合行（gateway 据此推 chat.event）
    if (res.ok) expect(res.message).toMatchObject({ id: post.message.id, status: 'failed', error: 'executor_error: boom' });
    const listed = listChatSessionForUser(db, u.id, sid);
    if (!listed.ok) throw new Error('list failed');
    expect(listed.messages[0].status).toBe('failed');
    expect(listed.messages[0].error).toBe('executor_error: boom');
    expect(getChatSessionRow(db, sid, u.id)?.session_id).toBeNull();
  });

  it('timeout 保留 session_id（会话仍有效，仅本轮超时）；总结回合失败不清 session_id', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('cli-old', sid);
    mkMessage(sid, 'user', 'message', 'q');
    const post = postChatMessageForUser(db, u.id, sid, 'q2', agent.id);
    if (!post.ok) throw new Error('post failed');
    handleChatFail(db, { chat_id: sid, message_id: post.message.id, reason: 'timeout' }, u.id, p.id);
    expect(getChatSessionRow(db, sid, u.id)?.session_id).toBe('cli-old');

    const req = requestChatSummaryForUser(db, u.id, sid, agent.id);
    if (!req.ok) throw new Error('summary request failed');
    handleChatFail(db, { chat_id: sid, message_id: req.message.id, reason: 'executor_error' }, u.id, p.id);
    expect(getChatSessionRow(db, sid, u.id)?.session_id).toBe('cli-old'); // 总结不依赖 resume，保留
  });

  it('归属不符/未知回合 → not_found', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    const post = postChatMessageForUser(db, u.id, sid, 'q', agent.id);
    if (!post.ok) throw new Error('post failed');
    expect(handleChatFail(db, { chat_id: sid, message_id: post.message.id, reason: 'busy' }, 99999, p.id)).toEqual({
      ok: false,
      code: 'not_found',
    });
    // 会话归属正确但回合 id 未知/已消解 → stale（非安全信号）；归属不符才 not_found
    expect(handleChatFail(db, { chat_id: sid, message_id: post.message.id + 77, reason: 'busy' }, u.id, p.id)).toEqual({
      ok: false,
      code: 'stale',
    });
  });
});

describe('懒过期 expireStaleChatTurns', () => {
  it('超宽限期的 pending → failed(timeout)；宽限期内保留；list 前自动过期', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', '新消息', 'pending', 10); // 10s 前：宽限期内
    mkMessage(sid, 'user', 'message', '旧消息', 'pending', 3600); // 1h 前：过期
    const expired = expireStaleChatTurns(db, sid);
    expect(expired).toBe(1);
    const listed = listChatSessionForUser(db, u.id, sid);
    if (!listed.ok) throw new Error('list failed');
    const byContent = new Map(listed.messages.map((m) => [m.content, m]));
    expect(byContent.get('旧消息')?.status).toBe('failed');
    expect(byContent.get('旧消息')?.error).toBe('timeout');
    expect(byContent.get('新消息')?.status).toBe('pending');
  });

  it('过期后可再发新消息（turn_in_progress 解除）', () => {
    const { u, p, agent } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', '卡死回合', 'pending', 3600);
    const res = postChatMessageForUser(db, u.id, sid, '重发', agent.id);
    expect(res.ok).toBe(true);
  });
});

describe('parseSummaryJson', () => {
  it('纯 JSON / 围栏 / 散文包裹三级兜底', () => {
    expect(parseSummaryJson('{"title":"t","description":"d"}')).toEqual({ title: 't', description: 'd' });
    expect(parseSummaryJson('```json\n{"title":"t","description":"d"}\n```')).toEqual({ title: 't', description: 'd' });
    expect(parseSummaryJson('好的，总结如下：{"title":"t","description":"d"} 以上。')).toEqual({ title: 't', description: 'd' });
  });

  it('形状不合 → null（非对象/缺 title/空 title/title 超长/非 JSON）', () => {
    expect(parseSummaryJson('不是 JSON')).toBeNull();
    expect(parseSummaryJson('[1,2]')).toBeNull();
    expect(parseSummaryJson('{"description":"d"}')).toBeNull();
    expect(parseSummaryJson('{"title":"  ","description":"d"}')).toBeNull();
    expect(parseSummaryJson(`{"title":"${'t'.repeat(501)}","description":"d"}`)).toBeNull();
    expect(parseSummaryJson('null')).toBeNull();
  });

  it('description 缺省允许（空串），title 去首尾空白', () => {
    expect(parseSummaryJson('{"title":" t ","description":""}')).toEqual({ title: 't', description: '' });
    expect(parseSummaryJson('{"title":"t"}')).toEqual({ title: 't', description: '' });
  });
});

describe('DTO 映射', () => {
  it('toChatSessionDTO：summary_json 解析为对象；坏 JSON → null', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET summary_json = ? WHERE id = ?').run(JSON.stringify({ title: 't', description: 'd' }), sid);
    const dto = toChatSessionDTO(db, getChatSessionRow(db, sid, u.id)!);
    expect(dto.summary).toEqual({ title: 't', description: 'd' });
    expect(dto.status).toBe('active');
    expect(dto.task).toBeNull(); // 未绑定任务 → null
    db.prepare('UPDATE chat_sessions SET summary_json = ? WHERE id = ?').run('{bad', sid);
    expect(toChatSessionDTO(db, getChatSessionRow(db, sid, u.id)!).summary).toBeNull();
  });

  it('toChatMessageDTO：字段直映射（无图 attachments=[]）；attachments_json 解析为元数据数组', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    const id = mkMessage(sid, 'user', 'message', 'hi');
    const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id)!;
    expect(toChatMessageDTO(row as never)).toEqual({
      id,
      role: 'user',
      kind: 'message',
      content: 'hi',
      status: 'replied',
      error: null,
      attachments: [],
      milestone: null,
      inject_state: null,
      verdict: null,
      tool: null,
      options_json: null, // T-116：question 行携选项 JSON，常规行恒 null
      task_public_id: null, // T-127：归属编号仅 task_progress 行携带，常规行恒 null
      edited_at: null, // T-137：编辑重发标记仅覆盖重发后的用户行携带，常规行恒 null
      created_at: (row as { created_at: string }).created_at,
    });
    const withImg = mkMessageWithImages(sid, 'user', '照这个做', [{ id: 3, filename: 'a.png', mime_type: 'image/png', size: 9 }]);
    const row2 = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(withImg)!;
    expect(toChatMessageDTO(row2 as never).attachments).toEqual([{ id: 3, filename: 'a.png', mime_type: 'image/png', size: 9 }]);
  });

  it('parseChatAttachments：坏 JSON/非数组/元素形状不合 → 丢弃（读取路径不 500）', () => {
    expect(parseChatAttachments(null)).toEqual([]);
    expect(parseChatAttachments('{bad')).toEqual([]);
    expect(parseChatAttachments('{"a":1}')).toEqual([]);
    expect(parseChatAttachments('[null, 3, "x"]')).toEqual([]);
    expect(parseChatAttachments('[{"id":"3","filename":"a"}]')).toEqual([]);
    expect(parseChatAttachments('[{"id":3,"filename":"a.png","mime_type":"image/png","size":1}]')).toEqual([
      { id: 3, filename: 'a.png', mime_type: 'image/png', size: 1 },
    ]);
  });
});

describe('resolveChatImageRefs / collectChatImageIds（聊天图片引用）', () => {
  it('归属校验：他人上传 → upload_not_found；去重后元数据与 uploads 行同源', () => {
    const { u, other } = stack();
    const up = mkUpload(u.id, 'mine.png', 'image/png', 100);
    const otherUp = mkUpload(other.id, 'theirs.png', 'image/png', 100);
    expect(resolveChatImageRefs(db, u.id, [otherUp])).toEqual({ ok: false, code: 'upload_not_found' });
    expect(resolveChatImageRefs(db, u.id, [999999])).toEqual({ ok: false, code: 'upload_not_found' });
    expect(resolveChatImageRefs(db, u.id, [up, up])).toEqual({ ok: true, attachments: [{ id: up, filename: 'mine.png', mime_type: 'image/png', size: 100 }] });
    expect(resolveChatImageRefs(db, u.id, [])).toEqual({ ok: true, attachments: [] });
  });

  it('大小/张数上限：单张 >5MB → image_too_large；去重后 >3 张 → image_too_large', () => {
    const { u } = stack();
    const big = mkUpload(u.id, 'big.png', 'image/png', CHAT_IMAGE_MAX_BYTES + 1);
    expect(resolveChatImageRefs(db, u.id, [big])).toEqual({ ok: false, code: 'image_too_large' });
    const exact = mkUpload(u.id, 'exact.png', 'image/png', CHAT_IMAGE_MAX_BYTES);
    expect(resolveChatImageRefs(db, u.id, [exact]).ok).toBe(true);
    const ids = [1, 2, 3, 4].map((i) => mkUpload(u.id, `a${i}.png`, 'image/png', 1));
    expect(resolveChatImageRefs(db, u.id, ids)).toEqual({ ok: false, code: 'image_too_large' });
  });

  it('collectChatImageIds：消息序去重收集；超上限截断（与任务 image_ids max=20 对齐）', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessageWithImages(sid, 'user', '', [
      { id: 11, filename: 'a.png', mime_type: 'image/png', size: 1 },
      { id: 12, filename: 'b.png', mime_type: 'image/png', size: 1 },
    ]);
    mkMessage(sid, 'user', 'message', '无图消息');
    mkMessageWithImages(sid, 'user', '', [{ id: 11, filename: 'a.png', mime_type: 'image/png', size: 1 }]); // 重复 id
    expect(collectChatImageIds(db, sid)).toEqual([11, 12]);
    const many = Array.from({ length: 25 }, (_, i) => 100 + i);
    mkMessageWithImages(sid, 'user', '', many.map((id) => ({ id, filename: `x${id}.png`, mime_type: 'image/png', size: 1 })));
    expect(collectChatImageIds(db, sid)).toHaveLength(20);
    expect(collectChatImageIds(db, 99999)).toEqual([]);
  });
});

describe('buildChatContextBlock（assign prompt 烘入）', () => {
  it('无会话 id / 会话不存在 / 无消息无总结 → null', () => {
    const { u, p } = stack();
    expect(buildChatContextBlock(db, null, u.id)).toBeNull();
    expect(buildChatContextBlock(db, 99999, u.id)).toBeNull();
    const sid = mkSession(u.id, p.id);
    expect(buildChatContextBlock(db, sid, u.id)).toBeNull();
  });

  it('有对话：总结块 + 旧→新消息序 + 单条截断', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET summary_json = ? WHERE id = ?').run(JSON.stringify({ title: '导出报表', description: '支持 CSV' }), sid);
    mkMessage(sid, 'user', 'message', '第一问');
    mkMessage(sid, 'agent', 'message', '第一答');
    mkMessage(sid, 'user', 'message', `${'x'.repeat(800)}`); // 超长 → 截断至 500
    const block = buildChatContextBlock(db, sid, u.id);
    expect(block).toContain('【需求沟通记录 · 自动生成】');
    expect(block).toContain('【沟通总结】导出报表');
    expect(block).toContain('支持 CSV');
    const userIdx = block!.indexOf('- [用户] 第一问');
    const agentIdx = block!.indexOf('- [Agent] 第一答');
    expect(userIdx).toBeGreaterThan(-1);
    expect(agentIdx).toBeGreaterThan(userIdx); // 旧→新
    expect(block).toContain('- [用户] ' + 'x'.repeat(500));
    expect(block).not.toContain('x'.repeat(501));
  });

  it('元回合（summarize_request/summary）不入记录块', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'system', 'summarize_request', '', 'replied');
    mkMessage(sid, 'system', 'summary', '{"title":"t"}');
    expect(buildChatContextBlock(db, sid, u.id)).toBeNull();
  });

  it('他人会话 id → null（IDOR）', () => {
    const { u, other, p } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', 'q');
    expect(buildChatContextBlock(db, sid, other.id)).toBeNull();
  });
});

describe('createTaskForUser × 聊天会话集成', () => {
  it('带 chat_session_id 建任务：上下文烘入 prompt + 会话保持 active 伴随频道（T-β 转化不关闭）', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    mkMessage(sid, 'user', 'message', '我要导出报表');
    mkMessage(sid, 'agent', 'message', '确认 CSV 格式？');
    db.prepare('UPDATE chat_sessions SET summary_json = ? WHERE id = ?').run(JSON.stringify({ title: '导出', description: 'CSV' }), sid);
    const res = createTaskForUser(db, u.id, { project_id: p.id, title: '导出报表', chat_session_id: sid });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.task.chat_session_id).toBe(sid);
    expect(getChatSessionRow(db, sid, u.id)?.status).toBe('active'); // 伴随频道：不再关闭
    const prompt = buildAssignPrompt(db, res.task);
    expect(prompt).toContain('【需求沟通记录 · 自动生成】');
    expect(prompt).toContain('【沟通总结】导出');
    expect(prompt).toContain('- [用户] 我要导出报表');
    expect(prompt).toContain('- [Agent] 确认 CSV 格式？');
    // 无聊天任务不含该块
    const plain = createTaskForUser(db, u.id, { project_id: p.id, title: 'plain' });
    if (plain.ok) expect(buildAssignPrompt(db, plain.task)).not.toContain('【需求沟通记录');
  });

  it('完整转存：会话引用图片随建任务转写为 screenshot 附件（uploads 行删除）；沟通记录块注记文件名', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    const chatUp = mkUpload(u.id, 'ref.png', 'image/png', 100);
    const dialogUp = mkUpload(u.id, 'extra.jpg', 'image/jpeg', 200);
    mkMessageWithImages(sid, 'user', '', [{ id: chatUp, filename: 'ref.png', mime_type: 'image/png', size: 100 }]);
    mkMessage(sid, 'agent', 'message', '明白，按参考图实现');
    const res = createTaskForUser(db, u.id, { project_id: p.id, title: '照做', chat_session_id: sid, image_ids: [dialogUp] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const arts = db.prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY id ASC').all(res.task.id) as Array<{
      kind: string;
      filename: string;
      mime_type: string;
    }>;
    // 显式 image_ids 在前、聊天引用在后；均转写为 screenshot 附件（dispatchNext 图片通道可见）
    expect(arts.map((a) => a.filename)).toEqual(['extra.jpg', 'ref.png']);
    expect(arts.every((a) => a.kind === 'screenshot' && a.mime_type.startsWith('image/'))).toBe(true);
    // 转写后 uploads 行删除（释放 50 张 pending 配额）
    expect((db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE user_id = ?').get(u.id) as { n: number }).n).toBe(0);
    // 沟通记录块：纯图消息注记文件名（不为空行）
    const prompt = buildAssignPrompt(db, res.task);
    expect(prompt).toContain('- [用户] （附图片：ref.png）');
    expect(prompt).toContain('- [Agent] 明白，按参考图实现');
  });

  it('完整转存上限：会话引用超 20 张截断（与任务 image_ids schema max 对齐）', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    const ups = Array.from({ length: 25 }, (_, i) => mkUpload(u.id, `img${i}.png`, 'image/png', 10));
    mkMessageWithImages(
      sid,
      'user',
      '',
      ups.map((id, i) => ({ id, filename: `img${i}.png`, mime_type: 'image/png', size: 10 })),
    );
    const res = createTaskForUser(db, u.id, { project_id: p.id, title: '多图', chat_session_id: sid });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect((db.prepare('SELECT COUNT(*) AS n FROM artifacts WHERE task_id = ?').get(res.task.id) as { n: number }).n).toBe(20);
  });

  it('聊天会话不存在/他人 → chat_session_not_found（任务不建）', () => {
    const { u, other, p } = stack();
    const sid = mkSession(other.id, p.id);
    const res = createTaskForUser(db, u.id, { project_id: p.id, title: 't', chat_session_id: sid });
    expect(res).toEqual({ ok: false, code: 'chat_session_not_found' });
    expect(createTaskForUser(db, u.id, { project_id: p.id, title: 't', chat_session_id: 99999 })).toEqual({
      ok: false,
      code: 'chat_session_not_found',
    });
    expect((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(0);
  });

  it('跨项目 chat_session_id → chat_session_not_found（防错误仓库上下文烘入）', () => {
    const { u, p } = stack();
    const p2 = createProject(db, { user_id: u.id, name: 'proj-b', repo_path: '/home/u/proj-b', base_branch: 'main' });
    const sid = mkSession(u.id, p2.id); // 会话属项目 B
    const res = createTaskForUser(db, u.id, { project_id: p.id, title: 't', chat_session_id: sid });
    expect(res).toEqual({ ok: false, code: 'chat_session_not_found' });
    expect((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(0);
    // 同项目建任务则通过
    expect(createTaskForUser(db, u.id, { project_id: p2.id, title: 't2', chat_session_id: sid }).ok).toBe(true);
  });

  it('createTask 仓库直建（无服务层校验路径）chat_session_id 缺省 null 不炸', () => {
    const { u, p } = stack();
    const row = createTask(db, {
      user_id: u.id, project_id: p.id, title: 't', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    expect(row.chat_session_id).toBeNull();
  });
});

describe('createChatSessionForUser × followup_of（接续源任务）', () => {
  it('合法编号 → source_task_id 落库（内部 id）；无编号 → null（普通聊天行为不变）', () => {
    const { u, p } = stack();
    const src = mkTask(u.id, p.id, '源任务');
    const res = createChatSessionForUser(db, u.id, p.id, src.public_id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.session.source_task_id).toBe(src.id);
    expect(res.session.user_id).toBe(u.id);
    expect(res.session.project_id).toBe(p.id);
    const plain = createChatSessionForUser(db, u.id, p.id);
    if (!plain.ok) return;
    expect(plain.session.source_task_id).toBeNull();
  });

  it('编号不存在/他人任务/跨项目任务 → source_not_found（404 语义，不建会话）', () => {
    const { u, other, p } = stack();
    const p2 = createProject(db, { user_id: u.id, name: 'proj-b', repo_path: '/home/u/proj-b', base_branch: 'main' });
    const otherTask = mkTask(other.id, p2.id, '他人任务');
    const otherProjTask = mkTask(u.id, p2.id, '同用户跨项目');
    expect(createChatSessionForUser(db, u.id, p.id, 'T-999999')).toEqual({ ok: false, code: 'source_not_found' });
    expect(createChatSessionForUser(db, u.id, p.id, otherTask.public_id)).toEqual({ ok: false, code: 'source_not_found' });
    expect(createChatSessionForUser(db, u.id, p.id, otherProjTask.public_id)).toEqual({ ok: false, code: 'source_not_found' });
    expect((db.prepare('SELECT COUNT(*) AS n FROM chat_sessions').get() as { n: number }).n).toBe(0);
  });
});

describe('buildChatTurnPrompt × 接续源任务上下文', () => {
  it('首轮 + 源任务 → 角色块改「创建接续任务（接续自 T-n『标题』）」+【源任务上下文】块', () => {
    const { u, p } = stack();
    const src = mkTask(u.id, p.id, '修复登录 bug');
    db.prepare("UPDATE tasks SET description = '登录页 500', status = 'done', result_summary = '已修复：token 刷新逻辑' WHERE id = ?").run(src.id);
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET source_task_id = ? WHERE id = ?').run(src.id, sid);
    const session = getChatSessionRow(db, sid, u.id);
    expect(session).not.toBeNull();
    const prompt = buildChatTurnPrompt(db, session!, '这个接续任务怎么做？', getProject(db, p.id, u.id));
    expect(prompt).toContain('【需求沟通 · 平台自动追加】');
    expect(prompt).toContain('创建接续任务');
    expect(prompt).toContain(`接续自 ${src.public_id}「修复登录 bug」`);
    expect(prompt).toContain('【源任务上下文 · 自动生成】');
    expect(prompt).toContain(`- 编号：${src.public_id}`);
    expect(prompt).toContain('- 标题：修复登录 bug');
    expect(prompt).toContain('- 描述：登录页 500');
    expect(prompt).toContain('- 结果摘要：已修复：token 刷新逻辑');
    expect(prompt).toContain('- 状态：done');
    // 首轮语义不变：要求块与用户消息保留
    expect(prompt).toContain('proj-a');
    expect(prompt).toContain('【用户消息】');
    expect(prompt).toContain('这个接续任务怎么做？');
    // 首轮语言约束烘在角色块要求第 1 条（T-97）
    expect(prompt).toContain('1. 用简体中文简洁回复');
  });

  it('首轮无源任务 → 角色块保持「创建新任务」（回归：普通新建聊天不变）', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    const session = getChatSessionRow(db, sid, u.id);
    expect(session).not.toBeNull();
    const prompt = buildChatTurnPrompt(db, session!, '我想加一个导出功能', getProject(db, p.id, u.id));
    expect(prompt).toContain('正在为项目「proj-a」创建新任务');
    expect(prompt).not.toContain('接续');
    expect(prompt).not.toContain('源任务上下文');
  });

  it('后续轮（session_id 已有值）→ 直发用户消息 + 轻量语言提醒（resume 已含上下文；T-97 语言约束不靠首轮记忆延续）', () => {
    const { u, p } = stack();
    const src = mkTask(u.id, p.id, '源');
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET source_task_id = ?, session_id = ? WHERE id = ?').run(src.id, 'cli-1', sid);
    const session = getChatSessionRow(db, sid, u.id);
    expect(session).not.toBeNull();
    const prompt = buildChatTurnPrompt(db, session!, '第二问', getProject(db, p.id, u.id));
    expect(prompt).toBe(`${CHAT_LANGUAGE_REMINDER}\n\n第二问`);
    expect(prompt).toContain('简体中文');
    // 带图续轮：提醒收头，其后【附带图片】说明 + 用户消息
    const withImg = buildChatTurnPrompt(db, session!, '看图说', getProject(db, p.id, u.id), [
      { id: 1, filename: 'a.png', mime_type: 'image/png', size: 3 },
    ]);
    expect(withImg).toContain(`${CHAT_LANGUAGE_REMINDER}\n\n【附带图片】`);
    expect(withImg).toContain('【附带图片】本条消息附有用户上传的 1 张图片（a.png）');
    expect(withImg.endsWith('看图说')).toBe(true);
  });

  it('描述/结果摘要超长 → 截断 800；字段缺失 → 省略对应行', () => {
    const { u, p } = stack();
    const src = mkTask(u.id, p.id, '长文源');
    db.prepare('UPDATE tasks SET description = ?, result_summary = ? WHERE id = ?').run('d'.repeat(2000), 'r'.repeat(2000), src.id);
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET source_task_id = ? WHERE id = ?').run(src.id, sid);
    const session = getChatSessionRow(db, sid, u.id);
    expect(session).not.toBeNull();
    const prompt = buildChatTurnPrompt(db, session!, 'q', getProject(db, p.id, u.id));
    expect(prompt).toContain(`- 描述：${'d'.repeat(800)}`);
    expect(prompt).not.toContain('d'.repeat(801));
    expect(prompt).toContain(`- 结果摘要：${'r'.repeat(800)}`);
    expect(prompt).not.toContain('r'.repeat(801));
    // 描述/结果摘要均缺失（普通新建未跑）→ 不输出对应行，编号/标题/状态仍在
    const src2 = mkTask(u.id, p.id, '无描述源');
    const sid2 = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET source_task_id = ? WHERE id = ?').run(src2.id, sid2);
    const session2 = getChatSessionRow(db, sid2, u.id);
    expect(session2).not.toBeNull();
    const prompt2 = buildChatTurnPrompt(db, session2!, 'q', getProject(db, p.id, u.id));
    expect(prompt2).toContain('- 编号：');
    expect(prompt2).not.toContain('- 描述：');
    expect(prompt2).not.toContain('- 结果摘要：');
    expect(prompt2).toContain('- 状态：pending');
  });

  it('源任务 id 悬空（任务已不存在）→ 回落普通角色块（防御，不打断沟通）', () => {
    const { u, p } = stack();
    const sid = mkSession(u.id, p.id);
    db.prepare('UPDATE chat_sessions SET source_task_id = 999999 WHERE id = ?').run(sid);
    const session = getChatSessionRow(db, sid, u.id);
    expect(session).not.toBeNull();
    const prompt = buildChatTurnPrompt(db, session!, 'q', getProject(db, p.id, u.id));
    expect(prompt).toContain('创建新任务');
    expect(prompt).not.toContain('源任务上下文');
  });
});
describe('listChatSessionsForUser（会话列表 · T-63 会话中心）', () => {
  it('返回属主会话：preview=最近一条对话消息截断、message_count 只计 kind=message、active 优先 + updated_at 倒序', () => {
    const { u, p } = stack();
    const s1 = mkSession(u.id, p.id);
    mkMessage(s1, 'user', 'message', '第一条消息', 'replied', 7200);
    mkMessage(s1, 'agent', 'message', `第二条${'长'.repeat(100)}`, 'replied', 3600);
    mkMessage(s1, 'system', 'summarize_request', '', 'replied', 1800); // 元回合不计入 count/preview
    const s2 = mkSession(u.id, p.id);
    closeChatSession(db, s2);
    const s3 = mkSession(u.id, p.id); // 空会话（active）
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now', '-1 hour') WHERE id = ?").run(s1);

    const list = listChatSessionsForUser(db, u.id);
    expect(list.map((s) => s.id)).toEqual([s3, s1, s2]); // active（新→旧）先于 closed
    const item1 = list.find((s) => s.id === s1)!;
    expect(item1.message_count).toBe(2);
    expect(item1.preview).toContain('第二条长');
    expect(item1.preview!.length).toBeLessThanOrEqual(CHAT_SESSION_PREVIEW_MAX);
    const item3 = list.find((s) => s.id === s3)!;
    expect(item3.preview).toBeNull();
    expect(item3.message_count).toBe(0);
  });

  it('T-α 起 24h 懒回收已移除：超窗 active 会话读取时保持 active（结束仅显式操作）', () => {
    const { u, p } = stack();
    const stale = mkSession(u.id, p.id);
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now', '-25 hours') WHERE id = ?").run(stale);
    const fresh = mkSession(u.id, p.id);
    const list = listChatSessionsForUser(db, u.id);
    const st = list.find((s) => s.id === stale)!;
    const fr = list.find((s) => s.id === fresh)!;
    expect(st.status).toBe('active');
    expect(fr.status).toBe('active');
  });

  it('过滤：project_id / status；他人会话不可见（IDOR 隔离）', () => {
    const { u, other, p } = stack();
    const p2 = createProject(db, { user_id: u.id, name: 'proj-b', repo_path: '/home/u/p2', base_branch: 'main' });
    const sA = mkSession(u.id, p.id);
    const sB = mkSession(u.id, p2.id);
    closeChatSession(db, sB);
    mkSession(other.id, p.id); // 他人会话

    expect(listChatSessionsForUser(db, u.id, { projectId: p.id }).map((s) => s.id)).toEqual([sA]);
    expect(listChatSessionsForUser(db, u.id, { status: 'closed' }).map((s) => s.id)).toEqual([sB]);
    expect(listChatSessionsForUser(db, other.id).length).toBe(1);
  });
});

describe('summarize 会话状态守卫（T-β：仅 active 放行——closed 不再可「从对话生成」）', () => {
  it('active 会话 requestChatSummary → ok；产物落 summary_json；状态保持 active（T-β 一步转任务）', () => {
    const { u, p, agent } = stack();
    updateAgentHeartbeat(db, agent.id, { status: 'online', last_seen_at: new Date().toISOString() });
    const s = createChatSessionForUser(db, u.id, p.id);
    expect(s.ok).toBe(true);
    mkMessage((s as { session: { id: number } }).session.id, 'user', 'message', '聊了需求', 'replied');

    const req = requestChatSummaryForUser(db, u.id, (s as { session: { id: number } }).session.id, agent.id);
    expect(req.ok).toBe(true);
    // 回传总结 → summary 行落库 + summary_json 更新（active 转化通道内生效）
    const rep = handleChatReply(
      db,
      { chat_id: (s as { session: { id: number } }).session.id, message_id: (req as { message: { id: number } }).message.id, session_id: 'cli-1', result: '{"title":"t","description":"d"}' },
      u.id,
      p.id,
    );
    expect(rep.ok).toBe(true);
    const row = getChatSessionRow(db, (s as { session: { id: number } }).session.id, u.id)!;
    expect(row.summary_json).toContain('"title":"t"');
    expect(row.status).toBe('active'); // 伴随频道：总结不改会话状态（收尾由任务终态驱动）
  });

  it('closed 会话发消息仍被拦（session_closed）——只读语义不变', () => {
    const { u, p, agent } = stack();
    updateAgentHeartbeat(db, agent.id, { status: 'online', last_seen_at: new Date().toISOString() });
    const s = createChatSessionForUser(db, u.id, p.id);
    expect(s.ok).toBe(true);
    const sid = (s as { session: { id: number } }).session.id;
    closeChatSession(db, sid);
    const post = postChatMessageForUser(db, u.id, sid, '还想聊', agent.id);
    expect(post).toEqual({ ok: false, code: 'session_closed' });
  });

  it('active 会话无用户消息 → summarize 仍 no_messages', () => {
    const { u, p, agent } = stack();
    updateAgentHeartbeat(db, agent.id, { status: 'online', last_seen_at: new Date().toISOString() });
    const s = createChatSessionForUser(db, u.id, p.id);
    expect(s.ok).toBe(true);
    const sid = (s as { session: { id: number } }).session.id;
    const req = requestChatSummaryForUser(db, u.id, sid, agent.id);
    expect(req).toEqual({ ok: false, code: 'no_messages' });
  });
});
