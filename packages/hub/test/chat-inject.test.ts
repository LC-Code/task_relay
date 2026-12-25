import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { TASK_INJECT_PENDING_MAX } from '@taskrelay/shared';
import { createAgent, createProject, createTask, createUser, openDatabase, updateTaskStatus } from '../src/db/index.js';
import * as chatService from '../src/services/chat-service.js';
import { cancelTask, handleComplete, handleFail } from '../src/services/task-service.js';

/**
 * 执行中用户指令注入（T-δ）服务层测试：
 * 判定回合路由（执行期消息 → judging）→ 判定回执（confirm + verdict）→ 确认注入/忽略
 * （守卫链 + 任务线程留痕 + task_inject 派发意图）→ ack 状态迁移 → 终态取消 pending
 * → 断线对账重发清单。
 */

let db: Database.Database;
let dbDir: string;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chat-inject-'));
  db = openDatabase(join(dbDir, 'hub.sqlite')).db;
});

afterEach(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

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
  return { a: mk('inject-a@tp.test', 'projA'), b: mk('inject-b@tp.test', 'projB') };
}

/** 建会话 + 建任务绑定（执行态 running、指定 agent；caps 可选注入 'inject'） */
function runningBoundTask(
  a: { uid: number; p: { id: number }; agent: { id: number } },
  title: string,
  opts: { caps?: boolean } = {},
) {
  const sid = chatService.createChatSessionForUser(db, a.uid, a.p.id);
  expect(sid.ok).toBe(true);
  const sessionId = (sid as { session: { id: number } }).session.id;
  const task = createTask(db, {
    user_id: a.uid, project_id: a.p.id, title, description: '原始描述', priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: null, parent_source: null,
  });
  db.prepare('UPDATE tasks SET chat_session_id = ?, agent_id = ? WHERE id = ?').run(sessionId, a.agent.id, task.id);
  updateTaskStatus(db, task.id, a.uid, ['pending'], 'assigned');
  updateTaskStatus(db, task.id, a.uid, ['assigned'], 'running');
  if (opts.caps) db.prepare("UPDATE agents SET caps_json = ? WHERE id = ?").run('["inject"]', a.agent.id);
  return { sessionId, task };
}

/** 推进一条用户消息到指定注入态（judging=直接落库；confirm/replied+confirm=模拟判定回执） */
function msgAt(sessionId: number, state: 'judging' | 'confirm', content = '把分页改成 20 条/页'): number {
  const info = db
    .prepare(
      "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, inject_state, verdict_json) VALUES (?, 'user', 'message', ?, ?, ?, ?)",
    )
    .run(
      sessionId,
      content,
      state === 'judging' ? 'pending' : 'replied',
      state,
      state === 'confirm' ? JSON.stringify({ verdict: 'task_instruction', reason: 'r' }) : null,
    );
  return Number(info.lastInsertRowid);
}

const injectState = (messageId: number): string | null =>
  (db.prepare('SELECT inject_state FROM chat_messages WHERE id = ?').get(messageId) as { inject_state: string | null }).inject_state;

describe('判定回合路由（postChatMessageForUser：执行期消息 → judging）', () => {
  it('会话有活跃绑定任务 → 判定回合：inject_state=judging、独立会话无 resume、prompt 含任务上下文与判定指令', () => {
    const s = stack();
    const { sessionId, task } = runningBoundTask(s.a, '执行中任务');
    // 会话已有 CLI 会话 id（正常轮次会 resume）——判定回合不得携带
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('chat-cli-sid', sessionId);
    const res = chatService.postChatMessageForUser(db, s.a.uid, sessionId, '把分页改成 20 条/页', s.a.agent.id);
    expect(res.ok).toBe(true);
    const ok = res as { message: { id: number }; dispatch: { frame: Record<string, unknown> } };
    expect(ok.message).toMatchObject({ role: 'user', kind: 'message', status: 'pending', inject_state: 'judging' });
    expect(ok.dispatch.frame.type).toBe('chat_assign');
    expect(ok.dispatch.frame.session_id).toBeUndefined(); // 判定=独立新会话（不 resume 会话）
    const prompt = String(ok.dispatch.frame.prompt);
    expect(prompt).toContain('执行中指令判定');
    expect(prompt).toContain(task.public_id);
    expect(prompt).toContain(task.title);
    expect(prompt).toContain('task_instruction');
    expect(prompt).toContain('把分页改成 20 条/页');
  });

  it('无活跃绑定任务（未绑定/已终态）→ 正常聊天回合：inject_state=NULL、resume 会话', () => {
    const s = stack();
    const sid = chatService.createChatSessionForUser(db, s.a.uid, s.a.p.id);
    const sessionId = (sid as { session: { id: number } }).session.id;
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('chat-cli-sid', sessionId);
    const res = chatService.postChatMessageForUser(db, s.a.uid, sessionId, '普通消息', s.a.agent.id);
    expect(res.ok).toBe(true);
    const ok = res as { message: { inject_state: string | null }; dispatch: { frame: Record<string, unknown> } };
    expect(ok.message.inject_state).toBeNull();
    expect(ok.dispatch.frame.session_id).toBe('chat-cli-sid');
    expect(String(ok.dispatch.frame.prompt)).not.toContain('执行中指令判定');

    // 绑定任务已终态（done）→ 会话按 T-β 转 converted 为只读；此处直接验证 active 会话 + 终态任务组合
    const { sessionId: sid2, task } = runningBoundTask(s.a, '已完任务');
    updateTaskStatus(db, task.id, s.a.uid, ['running'], 'done');
    // 会话保持 active（模拟转化前的窗口）也无活跃任务 → 正常回合
    const res2 = chatService.postChatMessageForUser(db, s.a.uid, sid2, '完事聊两句', s.a.agent.id);
    expect((res2 as { message: { inject_state: string | null } }).message.inject_state).toBeNull();
  });
});

describe('判定回执（handleChatReply/handleChatFail：judging 行为）', () => {
  it('chat_reply → status=replied + inject_state=confirm + verdict_json；不落 agent 行、不回写会话 session_id', () => {
    const s = stack();
    const { sessionId } = runningBoundTask(s.a, '判定任务');
    const mid = msgAt(sessionId, 'judging');
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('chat-cli-sid', sessionId);
    const res = chatService.handleChatReply(
      db,
      { chat_id: sessionId, message_id: mid, session_id: 'verdict-cli-sid', result: '{"verdict":"task_instruction","reason":"需求变更","suggestion":"建议注入"}' },
      s.a.uid,
      s.a.p.id,
    );
    expect(res.ok).toBe(true);
    const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(mid) as { status: string; inject_state: string; verdict_json: string };
    expect(row).toMatchObject({ status: 'replied', inject_state: 'confirm' });
    expect(JSON.parse(row.verdict_json)).toEqual({ verdict: 'task_instruction', reason: '需求变更', suggestion: '建议注入' });
    // 判定在独立会话执行 → 不落 agent 消息行、会话 session_id 不被覆盖
    expect((db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND role = 'agent'").get(sessionId) as { n: number }).n).toBe(0);
    expect((db.prepare('SELECT session_id FROM chat_sessions WHERE id = ?').get(sessionId) as { session_id: string }).session_id).toBe('chat-cli-sid');
  });

  it('verdict 解析容错：```json 围栏可解析；完全不可解析 → unclear 兜底（仍出确认按钮）', () => {
    const s = stack();
    const { sessionId } = runningBoundTask(s.a, '容错任务');
    const m1 = msgAt(sessionId, 'judging');
    const r1 = chatService.handleChatReply(
      db,
      { chat_id: sessionId, message_id: m1, session_id: 'v', result: '```json\n{"verdict":"irrelevant","reason":"闲聊"}\n```' },
      s.a.uid,
      s.a.p.id,
    );
    expect(r1.ok).toBe(true);
    const v1 = JSON.parse((db.prepare('SELECT verdict_json FROM chat_messages WHERE id = ?').get(m1) as { verdict_json: string }).verdict_json);
    expect(v1).toEqual({ verdict: 'irrelevant', reason: '闲聊' });

    const m2 = msgAt(sessionId, 'judging');
    const r2 = chatService.handleChatReply(db, { chat_id: sessionId, message_id: m2, session_id: 'v', result: '这不是 JSON' }, s.a.uid, s.a.p.id);
    expect(r2.ok).toBe(true);
    const v2 = JSON.parse((db.prepare('SELECT verdict_json FROM chat_messages WHERE id = ?').get(m2) as { verdict_json: string }).verdict_json);
    expect(v2.verdict).toBe('unclear');
    expect(v2.reason).toContain('这不是 JSON');
    expect(injectState(m2)).toBe('confirm');
  });

  it('chat_fail → 判定回合失败：status=failed + inject_state=dropped；不清会话 session_id（判定在独立会话）', () => {
    const s = stack();
    const { sessionId } = runningBoundTask(s.a, '失败判定');
    const mid = msgAt(sessionId, 'judging');
    db.prepare('UPDATE chat_sessions SET session_id = ? WHERE id = ?').run('chat-cli-sid', sessionId);
    const res = chatService.handleChatFail(db, { chat_id: sessionId, message_id: mid, reason: 'executor_error' }, s.a.uid, s.a.p.id);
    expect(res.ok).toBe(true);
    expect(db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(mid)).toMatchObject({ status: 'failed', inject_state: 'dropped' });
    expect((db.prepare('SELECT session_id FROM chat_sessions WHERE id = ?').get(sessionId) as { session_id: string }).session_id).toBe('chat-cli-sid');
  });
});

describe('确认注入/忽略（confirmChatInject：守卫链 + 留痕 + 派发意图）', () => {
  it('inject → queued + 任务线程留痕 comment（前缀+meta 寻址）+ task_inject 派发意图', () => {
    const s = stack();
    const { sessionId, task } = runningBoundTask(s.a, '注入任务', { caps: true });
    const mid = msgAt(sessionId, 'confirm', '把分页改成 20 条/页');
    const res = chatService.confirmChatInject(db, s.a.uid, sessionId, mid, 'inject');
    expect(res.ok).toBe(true);
    const ok = res as { message: { inject_state: string }; dispatch: { agentId: number; frame: Record<string, unknown> }; taskMessage: { taskPublicId: string; row: { content: string; kind: string; author_type: string; meta_json: string } } };
    expect(ok.message.inject_state).toBe('queued');
    expect(ok.dispatch.agentId).toBe(s.a.agent.id);
    // 帧内容 = 用户原文 + 语言提醒尾行（T-97）；留痕行保持用户原文（不附提醒）
    expect(ok.dispatch.frame).toEqual({
      type: 'task_inject',
      task_id: task.public_id,
      message_id: mid,
      content: chatService.buildTaskInjectFrameContent('把分页改成 20 条/页'),
    });
    expect(String(ok.dispatch.frame.content)).toContain(chatService.TASK_INJECT_LANG_REMINDER);
    expect(String(ok.dispatch.frame.content)).toContain('简体中文');
    // 任务线程留痕（messages 表）
    const rows = db.prepare('SELECT * FROM messages WHERE task_id = ?').all(task.id) as Array<{ kind: string; author_type: string; content: string; meta_json: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'comment', author_type: 'user' });
    expect(rows[0].content).toContain(chatService.TASK_INJECT_MESSAGE_PREFIX);
    expect(rows[0].content).toContain('把分页改成 20 条/页');
    expect(rows[0].content).not.toContain(chatService.TASK_INJECT_LANG_REMINDER);
    expect(JSON.parse(rows[0].meta_json)).toEqual({ injected: true, chat_session_id: sessionId, chat_message_id: mid });
    expect(ok.taskMessage.taskPublicId).toBe(task.public_id);
  });

  it('ignore → ignored（仅留会话：无留痕、无派发）', () => {
    const s = stack();
    const { sessionId, task } = runningBoundTask(s.a, '忽略任务', { caps: true });
    const mid = msgAt(sessionId, 'confirm');
    const res = chatService.confirmChatInject(db, s.a.uid, sessionId, mid, 'ignore');
    expect(res.ok).toBe(true);
    expect(injectState(mid)).toBe('ignored');
    expect((db.prepare('SELECT COUNT(*) AS n FROM messages WHERE task_id = ?').get(task.id) as { n: number }).n).toBe(0);
    expect((res as { dispatch?: unknown }).dispatch).toBeUndefined();
  });

  it('守卫：非 confirm 态 → invalid_state；消息/会话归属 → not_found', () => {
    const s = stack();
    const { sessionId } = runningBoundTask(s.a, '守卫任务', { caps: true });
    const mid = msgAt(sessionId, 'judging');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid, 'inject')).toEqual({ ok: false, code: 'invalid_state' });
    // 已确认（queued）再确认 → invalid_state（幂等拒绝，防重复注入）
    const mid2 = msgAt(sessionId, 'confirm');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid2, 'inject').ok).toBe(true);
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid2, 'inject')).toEqual({ ok: false, code: 'invalid_state' });
    // 他人会话/不存在消息 → not_found
    expect(chatService.confirmChatInject(db, s.b.uid, sessionId, mid2, 'inject')).toEqual({ ok: false, code: 'not_found' });
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, 999999, 'inject')).toEqual({ ok: false, code: 'not_found' });
  });

  it('守卫：绑定任务已终态 → task_not_active；agent 无 inject cap → inject_unsupported', () => {
    const s = stack();
    // 终态竞态兜底：confirm 态消息 + 任务刚完成（queued 应已被钩子取消，此处直接构造竞态）
    const { sessionId, task } = runningBoundTask(s.a, '终态竞态', { caps: true });
    const mid = msgAt(sessionId, 'confirm');
    updateTaskStatus(db, task.id, s.a.uid, ['running'], 'done');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid, 'inject')).toEqual({ ok: false, code: 'task_not_active' });

    // 无 caps agent（旧版本）→ inject_unsupported（不产生半态）；先清掉同 agent 先前用例设置的 caps
    db.prepare('UPDATE agents SET caps_json = NULL WHERE id = ?').run(s.a.agent.id);
    const f2 = runningBoundTask(s.a, '无cap任务');
    const mid2 = msgAt(f2.sessionId, 'confirm');
    expect(chatService.confirmChatInject(db, s.a.uid, f2.sessionId, mid2, 'inject')).toEqual({ ok: false, code: 'inject_unsupported' });
    expect(injectState(mid2)).toBe('confirm'); // 状态未动
  });

  it(`频控：queued ≥ ${TASK_INJECT_PENDING_MAX} → inject_cap（429 语义）`, () => {
    const s = stack();
    const { sessionId } = runningBoundTask(s.a, '频控任务', { caps: true });
    for (let i = 0; i < TASK_INJECT_PENDING_MAX; i += 1) {
      const mid = msgAt(sessionId, 'confirm', `指令 ${i}`);
      expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid, 'inject').ok).toBe(true);
    }
    const extra = msgAt(sessionId, 'confirm', '超限指令');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, extra, 'inject')).toEqual({ ok: false, code: 'inject_cap' });
    expect(injectState(extra)).toBe('confirm');
    // ignored/injected 状态不占频控配额
    db.prepare("UPDATE chat_messages SET inject_state = 'injected' WHERE inject_state = 'queued' AND chat_session_id = ?").run(sessionId);
    const again = msgAt(sessionId, 'confirm', '再来一条');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, again, 'inject').ok).toBe(true);
  });
});

describe('注入状态回执（handleTaskInjectAck）', () => {
  it('injected：queued→injected（幂等：重复回执原样）；dropped：queued→dropped；queued：无迁移', () => {
    const s = stack();
    const { sessionId, task } = runningBoundTask(s.a, '回执任务', { caps: true });
    const mid = msgAt(sessionId, 'confirm');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid, 'inject').ok).toBe(true);
    const r1 = chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: mid, state: 'injected' }, s.a.uid, s.a.p.id, s.a.agent.id);
    expect(r1.ok).toBe(true);
    expect(injectState(mid)).toBe('injected');
    // 重复回执（重连对账重发后 agent 重报）→ 幂等原样
    const r2 = chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: mid, state: 'injected' }, s.a.uid, s.a.p.id, s.a.agent.id);
    expect(r2.ok).toBe(true);
    expect(injectState(mid)).toBe('injected');
    // 已 injected 再报 dropped → 不后退
    chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: mid, state: 'dropped' }, s.a.uid, s.a.p.id, s.a.agent.id);
    expect(injectState(mid)).toBe('injected');

    const mid2 = msgAt(sessionId, 'confirm', '第二条');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid2, 'inject').ok).toBe(true);
    const rq = chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: mid2, state: 'queued' }, s.a.uid, s.a.p.id, s.a.agent.id);
    expect(rq.ok).toBe(true);
    expect(injectState(mid2)).toBe('queued');
    const rd = chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: mid2, state: 'dropped', reason: 'no active run' }, s.a.uid, s.a.p.id, s.a.agent.id);
    expect(rd.ok).toBe(true);
    expect(injectState(mid2)).toBe('dropped');
  });

  it('归属校验：他 agent/他用户回执 → not_found；消息不属任务绑定会话 → not_found', () => {
    const s = stack();
    const { sessionId, task } = runningBoundTask(s.a, '归属任务', { caps: true });
    const mid = msgAt(sessionId, 'confirm');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid, 'inject').ok).toBe(true);
    expect(chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: mid, state: 'injected' }, s.b.uid, s.b.p.id, s.b.agent.id)).toEqual({ ok: false, code: 'not_found' });
    expect(chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: mid, state: 'injected' }, s.a.uid, s.a.p.id, s.b.agent.id)).toEqual({ ok: false, code: 'not_found' });
    // 他会话的消息 id（不属本任务绑定会话）→ not_found
    const otherSid = chatService.createChatSessionForUser(db, s.a.uid, s.a.p.id);
    const otherMid = msgAt((otherSid as { session: { id: number } }).session.id, 'confirm');
    expect(chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: otherMid, state: 'injected' }, s.a.uid, s.a.p.id, s.a.agent.id)).toEqual({ ok: false, code: 'not_found' });
  });
});

describe('终态取消 pending + 断线对账重发清单', () => {
  it('handleComplete/handleFail/cancelTask → 会话 queued 行全部 dropped（返回被取消行）', () => {
    const s = stack();
    const { sessionId, task } = runningBoundTask(s.a, '完成取消', { caps: true });
    const m1 = msgAt(sessionId, 'confirm', '指令一');
    const m2 = msgAt(sessionId, 'confirm', '指令二');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, m1, 'inject').ok).toBe(true);
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, m2, 'inject').ok).toBe(true);
    const res = handleComplete(db, task.public_id, { session_id: 'cli', result: '完成' });
    expect(res.ok).toBe(true);
    expect((res as { droppedInjects: unknown[] }).droppedInjects).toHaveLength(2);
    expect(injectState(m1)).toBe('dropped');
    expect(injectState(m2)).toBe('dropped');
    // confirm 态（未确认）消息不受影响
    const m3 = msgAt(sessionId, 'confirm', '未确认');
    expect(injectState(m3)).toBe('confirm');

    const f = runningBoundTask(s.a, '失败取消');
    const fm = msgAt(f.sessionId, 'confirm');
    expect(chatService.confirmChatInject(db, s.a.uid, f.sessionId, fm, 'inject').ok).toBe(true);
    const fres = handleFail(db, f.task.public_id, 'timeout');
    expect((fres as { droppedInjects: unknown[] }).droppedInjects).toHaveLength(1);
    expect(injectState(fm)).toBe('dropped');

    const c = runningBoundTask(s.a, '取消任务');
    const cm = msgAt(c.sessionId, 'confirm');
    expect(chatService.confirmChatInject(db, s.a.uid, c.sessionId, cm, 'inject').ok).toBe(true);
    const cres = cancelTask(db, c.task.public_id, s.a.uid);
    expect((cres as { droppedInjects: unknown[] }).droppedInjects).toHaveLength(1);
    expect(injectState(cm)).toBe('dropped');
  });

  it('queuedInjectFramesForAgent：该 agent 名下任务的 queued 注入 → task_inject 帧清单；他 agent/他状态不计', () => {
    const s = stack();
    const { sessionId, task } = runningBoundTask(s.a, '对账任务', { caps: true });
    const mid = msgAt(sessionId, 'confirm', '对账指令');
    expect(chatService.confirmChatInject(db, s.a.uid, sessionId, mid, 'inject').ok).toBe(true);
    const frames = chatService.queuedInjectFramesForAgent(db, s.a.agent.id);
    expect(frames).toEqual([
      { type: 'task_inject', task_id: task.public_id, message_id: mid, content: chatService.buildTaskInjectFrameContent('对账指令') },
    ]);
    // 他 agent 无份；injected 后清单为空
    expect(chatService.queuedInjectFramesForAgent(db, s.b.agent.id)).toEqual([]);
    chatService.handleTaskInjectAck(db, { task_id: task.public_id, message_id: mid, state: 'injected' }, s.a.uid, s.a.p.id, s.a.agent.id);
    expect(chatService.queuedInjectFramesForAgent(db, s.a.agent.id)).toEqual([]);
  });
});
