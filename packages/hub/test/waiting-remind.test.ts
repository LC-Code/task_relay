import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { WAITING_REMIND_MARKER } from '@taskrelay/shared';
import { createAgent, createProject, createUser, insertMessage, openDatabase, updateTaskStatus, createTask } from '../src/db/index.js';
import * as chatService from '../src/services/chat-service.js';

/**
 * T-102 超时双轨 Hub 侧测试：
 * handleChatToolActivity（对话线程工具活动帧校验与合成转发载荷——不落库）+
 * sweepWaitingConfirmReminders（waiting_confirm 等待提醒：超阈值恰好一条/回答后不再提醒/
 * 新一轮 question 重新提醒/未绑定与归档会话跳过）。
 */

let db: Database.Database;
let dbDir: string;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-wait-remind-'));
  db = openDatabase(join(dbDir, 'hub.sqlite')).db;
});

afterEach(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

/** 甲乙用户各带 agent/项目（乙做归属不符对照） */
function stack() {
  const mk = (email: string, projName: string) => {
    const u = createUser(db, { email, password_hash: 'h', name: 'n', role: 'user', status: 'active' });
    const uid = u.id;
    const p = createProject(db, { user_id: uid, name: projName, repo_path: `/home/${uid}/proj`, base_branch: 'main' });
    const agent = createAgent(db, {
      user_id: uid, project_id: p.id, name: `agent-${uid}`, token_hash: `h-${uid}`, key_mask: 'm',
      allowed_workdirs: ['/home'], max_concurrency: 2,
    });
    return { uid, p, agent };
  };
  return { a: mk('remind-a@tp.test', 'projA'), b: mk('remind-b@tp.test', 'projB') };
}

/** 建会话 + 建任务绑定 + 派给 agent + 推进 waiting_confirm（带本轮 question 消息） */
function waitingTaskFixture(
  a: { uid: number; p: { id: number }; agent: { id: number } },
  title: string,
  opts: { askedAtMs?: number } = {},
): { sessionId: number; taskId: number; publicId: string; questionId: number } {
  const sid = chatService.createChatSessionForUser(db, a.uid, a.p.id);
  const sessionId = (sid as { session: { id: number } }).session.id;
  const task = createTask(db, {
    user_id: a.uid, project_id: a.p.id, title, description: '描述', priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: null, parent_source: null,
  });
  db.prepare('UPDATE tasks SET chat_session_id = ? WHERE id = ?').run(sessionId, task.id);
  db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(a.agent.id, task.id);
  updateTaskStatus(db, task.id, a.uid, ['pending'], 'assigned');
  updateTaskStatus(db, task.id, a.uid, ['assigned'], 'running');
  const q = insertMessage(db, {
    task_id: task.id, author_type: 'agent', author_id: null, kind: 'question', content: '选哪个？', options: ['A', 'B'], meta: null,
  }) as { id: number };
  if (opts.askedAtMs !== undefined) {
    db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(new Date(opts.askedAtMs).toISOString().replace('T', ' ').slice(0, 19), q.id);
  }
  updateTaskStatus(db, task.id, a.uid, ['running'], 'waiting_confirm');
  return { sessionId, taskId: task.id, publicId: task.public_id, questionId: q.id };
}

const remindRows = (sid: number): Array<{ content: string }> =>
  db
    .prepare("SELECT content FROM chat_messages WHERE chat_session_id = ? AND kind = 'task_progress' AND content LIKE ? || '%' ORDER BY id ASC")
    .all(sid, WAITING_REMIND_MARKER) as Array<{ content: string }>;

describe('handleChatToolActivity（对话线程工具活动帧：校验 + 合成转发载荷）', () => {
  it('合法帧 → 合成 chat.event 行（负数 id、kind=tool_activity、tool/content 分列），不落库', () => {
    const s = stack();
    const sid = chatService.createChatSessionForUser(db, s.a.uid, s.a.p.id);
    const sessionId = (sid as { session: { id: number } }).session.id;
    const info = db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', ?, 'pending')")
      .run(sessionId, '帮我看看');
    const messageId = Number(info.lastInsertRowid);
    const res = chatService.handleChatToolActivity(db, { chat_id: sessionId, message_id: messageId, tool: 'Read', summary: 'src/a.ts' }, s.a.uid, s.a.p.id);
    expect(res.ok).toBe(true);
    const { message } = res as { ok: true; sessionId: number; message: { id: number; kind: string; tool: string | null; content: string; role: string } };
    expect(message).toMatchObject({ id: -messageId, kind: 'tool_activity', role: 'system', tool: 'Read', content: 'src/a.ts', status: 'replied' });
    // 不落库：库中不存在 kind=tool_activity 行（REST 响应天然不含）
    expect((db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE kind = 'tool_activity'").get() as { n: number }).n).toBe(0);
  });

  it('归属不符（他用户/他项目）/会话非 active → not_found 不转发', () => {
    const s = stack();
    const sid = chatService.createChatSessionForUser(db, s.a.uid, s.a.p.id);
    const sessionId = (sid as { session: { id: number } }).session.id;
    const info = db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', ?, 'pending')")
      .run(sessionId, 'q');
    const messageId = Number(info.lastInsertRowid);
    expect(chatService.handleChatToolActivity(db, { chat_id: sessionId, message_id: messageId, tool: 'Read', summary: 'x' }, s.b.uid, s.b.p.id)).toEqual({ ok: false, code: 'not_found' });
    db.prepare("UPDATE chat_sessions SET status = 'converted' WHERE id = ?").run(sessionId);
    expect(chatService.handleChatToolActivity(db, { chat_id: sessionId, message_id: messageId, tool: 'Read', summary: 'x' }, s.a.uid, s.a.p.id)).toEqual({ ok: false, code: 'not_found' });
  });

  it('回合已消解（非 pending）/message_id 不属会话 → stale 不转发（回合结束后不再拉起活动条）', () => {
    const s = stack();
    const sid = chatService.createChatSessionForUser(db, s.a.uid, s.a.p.id);
    const sessionId = (sid as { session: { id: number } }).session.id;
    const info = db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', ?, 'replied')")
      .run(sessionId, '已回复');
    const messageId = Number(info.lastInsertRowid);
    expect(chatService.handleChatToolActivity(db, { chat_id: sessionId, message_id: messageId, tool: 'Read', summary: 'x' }, s.a.uid, s.a.p.id)).toEqual({ ok: false, code: 'stale' });
    expect(chatService.handleChatToolActivity(db, { chat_id: sessionId, message_id: 999999, tool: 'Read', summary: 'x' }, s.a.uid, s.a.p.id)).toEqual({ ok: false, code: 'stale' });
  });
});

describe('sweepWaitingConfirmReminders（等待确认提醒：只提醒不熔断，每轮恰好一条）', () => {
  it('停留超阈值 → 恰好落一条提醒（重复扫描不重复提醒）；未超阈值不提醒', () => {
    const s = stack();
    const now = Date.now();
    const f = waitingTaskFixture(s.a, '等待任务', { askedAtMs: now - 25 * 3600_000 }); // 超 24h
    const hits = chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 24 * 3600_000, now });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ userId: s.a.uid, taskPublicId: f.publicId, chatSessionId: f.sessionId });
    expect(hits[0].row.content).toContain(WAITING_REMIND_MARKER);
    expect(hits[0].row.content).toContain(f.publicId);
    expect(hits[0].row.content).toContain('不会自动取消');
    // 重复扫描：本轮已提醒 → 不再提醒（恰好一条）
    expect(chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 24 * 3600_000, now })).toHaveLength(0);
    expect(remindRows(f.sessionId)).toHaveLength(1);
    // 未超阈值的新任务不提醒
    const fresh = waitingTaskFixture(s.a, '新问题任务', { askedAtMs: now - 60_000 });
    expect(chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 24 * 3600_000, now })).toHaveLength(0);
    expect(remindRows(fresh.sessionId)).toHaveLength(0);
  });

  it('回答后（离开 waiting_confirm）不再提醒；新一轮 question 超阈值 → 重新提醒一次', () => {
    const s = stack();
    const now = Date.now();
    const f = waitingTaskFixture(s.a, '多轮任务', { askedAtMs: now - 25 * 3600_000 });
    expect(chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 24 * 3600_000, now })).toHaveLength(1);
    // 用户回答 → running（不在扫描集合）
    updateTaskStatus(db, f.taskId, s.a.uid, ['waiting_confirm'], 'running');
    expect(chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 24 * 3600_000, now })).toHaveLength(0);
    // Agent 再次 question → 新一轮 waiting（question 晚于旧提醒 → 判定「本轮未提醒」再提醒一次）。
    // 时序模拟：旧提醒回填为 26h 前（早于本轮 question 的 25h 前——真实次序：先提醒、人答、再问）
    updateTaskStatus(db, f.taskId, s.a.uid, ['running'], 'waiting_confirm');
    const q2 = insertMessage(db, {
      task_id: f.taskId, author_type: 'agent', author_id: null, kind: 'question', content: '还要哪个？', options: ['C', 'D'], meta: null,
    }) as { id: number };
    const sqlTime = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(sqlTime(now - 25 * 3600_000), q2.id);
    db.prepare("UPDATE chat_messages SET created_at = ? WHERE chat_session_id = ? AND kind = 'task_progress'").run(sqlTime(now - 26 * 3600_000), f.sessionId);
    const hits2 = chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 24 * 3600_000, now });
    expect(hits2).toHaveLength(1);
    expect(remindRows(f.sessionId)).toHaveLength(2); // 每轮一条，共两条
    expect(chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 24 * 3600_000, now })).toHaveLength(0);
  });

  it('未绑定会话的任务跳过；绑定会话但已归档（converted）跳过', () => {
    const s = stack();
    const now = Date.now();
    // 未绑定（chat_session_id NULL）——不在扫描 SQL 集合
    const unbound = createTask(db, {
      user_id: s.a.uid, project_id: s.a.p.id, title: '未绑定任务', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(s.a.agent.id, unbound.id);
    updateTaskStatus(db, unbound.id, s.a.uid, ['pending'], 'waiting_confirm');
    expect(chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 0, now })).toHaveLength(0);
    // 绑定但会话 converted（归档只读）——recordTaskProgress 返回 null 不入命中
    const f = waitingTaskFixture(s.a, '归档会话任务', { askedAtMs: now - 25 * 3600_000 });
    db.prepare("UPDATE chat_sessions SET status = 'converted' WHERE id = ?").run(f.sessionId);
    expect(chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 24 * 3600_000, now })).toHaveLength(0);
  });

  it('无 question 消息的 waiting_confirm 任务防御跳过（不崩不提醒）', () => {
    const s = stack();
    const now = Date.now();
    const f = waitingTaskFixture(s.a, '无问题任务');
    db.prepare("DELETE FROM messages WHERE id = ?").run(f.questionId);
    expect(chatService.sweepWaitingConfirmReminders(db, { thresholdMs: 0, now })).toHaveLength(0);
  });
});
