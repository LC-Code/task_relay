import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { CHAT_PROGRESS_MAX_PER_TASK } from '@taskrelay/shared';
import { createAgent, createProject, createTask, createUser, openDatabase, updateTaskStatus } from '../src/db/index.js';
import * as chatService from '../src/services/chat-service.js';
import { buildAssignPrompt, cancelTask, CHAT_PROGRESS_DISCIPLINE_BLOCK, dispatchNext, handleComplete, handleFail, handleStarted } from '../src/services/task-service.js';

/**
 * 任务进度进伴随会话（T-γ）服务层测试：
 * handleChatProgress 校验链（归属/绑定/终态/配额）+ 固定事件生命周期落库
 * （started=runner 侧、complete/failed/cancelled=hub 终态收尾——先落库后转 converted）
 * + assign prompt 纪律块烘入 + 派发帧 chat_id 下发。
 */

let db: Database.Database;
let dbDir: string;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chat-prog-'));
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
  return { a: mk('prog-a@tp.test', 'projA'), b: mk('prog-b@tp.test', 'projB') };
}

/** 建会话 + 建任务并绑定（不派发：状态由用例自行推进） */
function boundTaskFixture(a: { uid: number; p: { id: number }; agent: { id: number } }, title: string) {
  const sid = chatService.createChatSessionForUser(db, a.uid, a.p.id);
  expect(sid.ok).toBe(true);
  const sessionId = (sid as { session: { id: number } }).session.id;
  const task = createTask(db, {
    user_id: a.uid, project_id: a.p.id, title, description: '描述', priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: null, parent_source: null,
  });
  db.prepare('UPDATE tasks SET chat_session_id = ? WHERE id = ?').run(sessionId, task.id);
  return { sessionId, task };
}

/** 任务侧直接绑会话（不建消息轮）+ 指定 agent 执行 */
function agentBoundTask(a: { uid: number; p: { id: number }; agent: { id: number } }, title: string) {
  const f = boundTaskFixture(a, title);
  db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(a.agent.id, f.task.id);
  return f;
}

const progressRows = (sid: number): Array<{ id: number; role: string; kind: string; content: string; status: string; milestone: string | null; task_public_id: string | null }> =>
  db
    .prepare("SELECT id, role, kind, content, status, milestone, task_public_id FROM chat_messages WHERE chat_session_id = ? AND kind = 'task_progress' ORDER BY id ASC")
    .all(sid) as Array<{ id: number; role: string; kind: string; content: string; status: string; milestone: string | null; task_public_id: string | null }>;

const sessStatus = (sid: number): string | null =>
  (db.prepare('SELECT status FROM chat_sessions WHERE id = ?').get(sid) as { status: string } | undefined)?.status ?? null;

describe('handleChatProgress（chat_progress 帧：校验链 + 落库）', () => {
  it('合法里程碑帧 → 落 task_progress 行（role=system、status=replied、milestone 列）并返回', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '里程碑任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'assigned');
    updateTaskStatus(db, task.id, s.a.uid, ['assigned'], 'running');

    const res = chatService.handleChatProgress(
      db,
      { chat_id: sessionId, task_id: task.public_id, content: '测试通过：单元测试全绿' },
      s.a.uid,
      s.a.p.id,
      s.a.agent.id,
    );
    expect(res.ok).toBe(true);
    const rows = progressRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      role: 'system',
      kind: 'task_progress',
      content: '测试通过：单元测试全绿',
      status: 'replied',
      milestone: null,
      task_public_id: task.public_id, // T-127：agent 上报通道落库携归属任务编号
    });
    // 会话 updated_at 刷新（活跃度信号——列表排序/预览周期）
    const sess = db.prepare('SELECT updated_at FROM chat_sessions WHERE id = ?').get(sessionId) as { updated_at: string };
    expect(sess.updated_at).toBeTruthy();
  });

  it('milestone 可选字段落列（agent 帧带 started/complete 枚举值时）', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '带里程碑任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    const res = chatService.handleChatProgress(
      db,
      { chat_id: sessionId, task_id: task.public_id, content: '里程碑进展', milestone: 'started' },
      s.a.uid,
      s.a.p.id,
      s.a.agent.id,
    );
    expect(res.ok).toBe(true);
    expect(progressRows(sessionId)[0].milestone).toBe('started');
    expect(progressRows(sessionId)[0].task_public_id).toBe(task.public_id); // T-127
  });

  it('他 agent/他用户/他项目回传 → not_found（归属不符=404 语义，不落库）', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '归属任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    const frame = { chat_id: sessionId, task_id: task.public_id, content: 'c' };
    // 乙 agent（不同用户/项目）回传 → not_found
    expect(chatService.handleChatProgress(db, frame, s.b.uid, s.b.p.id, s.b.agent.id)).toEqual({ ok: false, code: 'not_found' });
    // 同用户同项目但 agent.id 不符（非执行方——b 项目他 agent）→ not_found
    expect(chatService.handleChatProgress(db, frame, s.a.uid, s.a.p.id, s.b.agent.id)).toEqual({ ok: false, code: 'not_found' });
    // 任务未派发（agent_id NULL）→ not_found（无执行方，无进度可言）
    const pending = boundTaskFixture(s.a, '未派发任务');
    updateTaskStatus(db, pending.task.id, s.a.uid, ['pending'], 'running');
    expect(
      chatService.handleChatProgress(
        db,
        { chat_id: pending.sessionId, task_id: pending.task.public_id, content: 'c' },
        s.a.uid,
        s.a.p.id,
        s.a.agent.id,
      ),
    ).toEqual({ ok: false, code: 'not_found' });
    expect(progressRows(sessionId)).toHaveLength(0);
  });

  it('任务未绑定该会话 / chat_id 与绑定不符 → binding_mismatch', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '绑定不符任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    // chat_id ≠ task.chat_session_id（指鹿为马）
    expect(
      chatService.handleChatProgress(db, { chat_id: sessionId + 100, task_id: task.public_id, content: 'c' }, s.a.uid, s.a.p.id, s.a.agent.id),
    ).toEqual({ ok: false, code: 'binding_mismatch' });
    // 未绑定会话的任务（chat_session_id NULL）
    const unbound = createTask(db, {
      user_id: s.a.uid, project_id: s.a.p.id, title: '未绑定任务', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(s.a.agent.id, unbound.id);
    updateTaskStatus(db, unbound.id, s.a.uid, ['pending'], 'running');
    expect(
      chatService.handleChatProgress(db, { chat_id: sessionId, task_id: unbound.public_id, content: 'c' }, s.a.uid, s.a.p.id, s.a.agent.id),
    ).toEqual({ ok: false, code: 'binding_mismatch' });
    expect(progressRows(sessionId)).toHaveLength(0);
  });

  it('会话非 active（converted 归档）→ binding_mismatch；任务终态 → terminal_state（迟到帧丢弃）', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '归档会话任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    db.prepare("UPDATE chat_sessions SET status = 'converted' WHERE id = ?").run(sessionId);
    expect(
      chatService.handleChatProgress(db, { chat_id: sessionId, task_id: task.public_id, content: 'c' }, s.a.uid, s.a.p.id, s.a.agent.id),
    ).toEqual({ ok: false, code: 'binding_mismatch' });

    const f2 = agentBoundTask(s.a, '终态任务');
    updateTaskStatus(db, f2.task.id, s.a.uid, ['pending'], 'running');
    updateTaskStatus(db, f2.task.id, s.a.uid, ['running'], 'done');
    expect(
      chatService.handleChatProgress(db, { chat_id: f2.sessionId, task_id: f2.task.public_id, content: '迟到' }, s.a.uid, s.a.p.id, s.a.agent.id),
    ).toEqual({ ok: false, code: 'terminal_state' });
    expect(progressRows(f2.sessionId)).toHaveLength(0);
  });

  it('配额：会话已有 CHAT_PROGRESS_MAX_PER_TASK 条 → progress_cap 丢弃不落库', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '配额任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    const mk = (i: number): void => {
      db
        .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'system', 'task_progress', ?, 'replied')")
        .run(sessionId, `历史进度 ${i}`);
    };
    for (let i = 0; i < CHAT_PROGRESS_MAX_PER_TASK; i += 1) mk(i);
    expect(
      chatService.handleChatProgress(db, { chat_id: sessionId, task_id: task.public_id, content: '超限' }, s.a.uid, s.a.p.id, s.a.agent.id),
    ).toEqual({ ok: false, code: 'progress_cap' });
    expect(progressRows(sessionId)).toHaveLength(CHAT_PROGRESS_MAX_PER_TASK);
  });

  it('进度消息不占会话 busy：hasActivePendingTurn / 回合守卫不受影响（纯下行）', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '纯下行任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    expect(
      chatService.handleChatProgress(db, { chat_id: sessionId, task_id: task.public_id, content: '纯下行' }, s.a.uid, s.a.p.id, s.a.agent.id).ok,
    ).toBe(true);
    expect(chatService.hasActivePendingTurn(db, sessionId)).toBe(false); // 不占 busy
    // 转化建任务不被进度消息阻挡（message_cap 计数不变）——守卫照常放行
    const post = chatService.postChatMessageForUser(db, s.a.uid, sessionId, '继续聊', s.a.agent.id);
    expect(post.ok).toBe(true);
  });
});

describe('固定事件生命周期落库（T-γ：先落库、后转 converted）', () => {
  it('handleStarted → started 进度行（runner 固定事件；绑定会话任务）', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '开始任务');
    db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(s.a.agent.id, task.id);
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'assigned');
    const res = handleStarted(db, task.public_id, 'cli-sid');
    expect(res.ok).toBe(true);
    const rows = progressRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'task_progress', milestone: 'started', role: 'system' });
    expect(rows[0].content).toContain(task.public_id);
    expect(rows[0].content).toContain('开始执行');
    expect(rows[0].task_public_id).toBe(task.public_id); // T-127：hub 固定事件通道落库携归属编号
  });

  it('handleComplete → complete 收尾行先落库、会话后转 converted（重进会话可见摘要）', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '完成任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    const res = handleComplete(db, task.public_id, { session_id: 'cli', result: '交付说明：全量测试通过' });
    expect(res.ok).toBe(true);
    const rows = progressRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].milestone).toBe('complete');
    expect(rows[0].content).toContain('交付说明：全量测试通过'); // 附 result_summary 摘要
    expect(rows[0].task_public_id).toBe(task.public_id); // T-127
    expect(sessStatus(sessionId)).toBe('converted'); // 收尾行落库后才归档
  });

  it('handleFail → failed 收尾行（reason[:detail] 摘要）先落库、后转 converted', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, '失败任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    const res = handleFail(db, task.public_id, 'timeout', '超过时限');
    expect(res.ok).toBe(true);
    const rows = progressRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].milestone).toBe('failed');
    expect(rows[0].content).toContain('timeout');
    expect(rows[0].content).toContain('超过时限');
    expect(sessStatus(sessionId)).toBe('converted');
  });

  it('cancelTask → cancelled 收尾行（hub 兜底：pending 未派发即取消同样覆盖）', () => {
    const s = stack();
    const { sessionId, task } = boundTaskFixture(s.a, '取消任务');
    // pending 状态（未派发）取消——runner 缺位场景由 hub 落库
    const res = cancelTask(db, task.public_id, s.a.uid);
    expect(res.ok).toBe(true);
    const rows = progressRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].milestone).toBe('cancelled');
    expect(rows[0].content).toContain('已取消');
    expect(sessStatus(sessionId)).toBe('active'); // 软解绑保持 active（T-β）
  });

  it('未绑定会话的任务：全程零进度行（started/complete/fail/cancel）', () => {
    const s = stack();
    const task = createTask(db, {
      user_id: s.a.uid, project_id: s.a.p.id, title: '无会话任务', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    expect(handleComplete(db, task.public_id, { session_id: 'cli', result: 'r' }).ok).toBe(true);
    const t2 = createTask(db, {
      user_id: s.a.uid, project_id: s.a.p.id, title: '无会话取消', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    expect(cancelTask(db, t2.public_id, s.a.uid).ok).toBe(true);
    expect((db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE kind = 'task_progress'").get() as { n: number }).n).toBe(0);
  });
});

describe('assign prompt 纪律块 + 派发帧（T-γ）', () => {
  it('绑定会话任务 → 烘入伴随会话进度纪律块（CHAT_PROGRESS 标记行约定）；未绑定不烘入', () => {
    const s = stack();
    const { sessionId, task } = boundTaskFixture(s.a, '纪律块任务');
    const prompt = buildAssignPrompt(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id) as never);
    expect(prompt).toContain(CHAT_PROGRESS_DISCIPLINE_BLOCK);
    expect(prompt).toContain('CHAT_PROGRESS: <一句话进展>');
    expect(prompt).toContain('探索完成 / 方案定稿 / 实现完成 / 测试通过 / 准备提交 / 遇到阻塞');

    const plain = createTask(db, {
      user_id: s.a.uid, project_id: s.a.p.id, title: '普通任务', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    void sessionId;
    const plainPrompt = buildAssignPrompt(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(plain.id) as never);
    expect(plainPrompt).not.toContain(CHAT_PROGRESS_DISCIPLINE_BLOCK);
    expect(plainPrompt).not.toContain('CHAT_PROGRESS');
  });

  it('dispatchNext → AssignPayload 携带 chat_id（绑定任务）；未绑定省略键', () => {
    const s = stack();
    const { task } = boundTaskFixture(s.a, '派发任务');
    const payload = dispatchNext(db, s.a.agent.id);
    expect(payload?.task_id).toBe(task.public_id);
    expect(payload?.chat_id).toBeGreaterThan(0); // 绑定 → 下发伴随会话 id
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'assigned');
    expect(dispatchNext(db, s.a.agent.id)).toBeNull(); // 并发占满（max_concurrency=2：1 占用 + 1 已派）
    const { task: plain } = (() => {
      const t = createTask(db, {
        user_id: s.b.uid, project_id: s.b.p.id, title: '乙项目任务', description: null, priority: 'medium',
        permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
        followup_of: null, parent_source: null,
      });
      return { task: t };
    })();
    const bPayload = dispatchNext(db, s.b.agent.id);
    expect(bPayload?.task_id).toBe(plain.public_id);
    expect(bPayload?.chat_id).toBeUndefined(); // 未绑定 → 省略键（Agent 零 chat_progress 行为）
  });
});

describe('T-127 进度行归属编号：DTO 透出 + 存量库列迁移', () => {
  it('toChatMessageDTO 携 task_public_id（REST 与 WS chat.event 同源 DTO）', () => {
    const s = stack();
    const { sessionId, task } = agentBoundTask(s.a, 'DTO 透出任务');
    updateTaskStatus(db, task.id, s.a.uid, ['pending'], 'running');
    const res = chatService.handleChatProgress(
      db,
      { chat_id: sessionId, task_id: task.public_id, content: '实现完成：核心逻辑落地' },
      s.a.uid,
      s.a.p.id,
      s.a.agent.id,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const dto = chatService.toChatMessageDTO(res.message);
    expect(dto.task_public_id).toBe(task.public_id);
    expect(dto.kind).toBe('task_progress');
  });

  it('存量库缺 task_public_id 列 → openDatabase PRAGMA 补列，历史行 NULL（前端回退解析 content）', () => {
    const s = stack();
    const { sessionId } = agentBoundTask(s.a, '存量迁移任务');
    const sid = db.prepare('SELECT id FROM chat_sessions WHERE id = ?').get(sessionId) as { id: number };
    expect(sid.id).toBe(sessionId);
    // 模拟存量库：落一条进度行后删列重开（openDatabase 启动期 PRAGMA 幂等补列）
    db.prepare(
      "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, milestone) VALUES (?, 'system', 'task_progress', '任务 T-9 开始执行', 'replied', 'started')",
    ).run(sessionId);
    db.prepare('ALTER TABLE chat_messages DROP COLUMN task_public_id').run();
    db.close();
    db = openDatabase(join(dbDir, 'hub.sqlite')).db;
    const cols = db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === 'task_public_id')).toBe(true);
    const rows = progressRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].task_public_id).toBeNull();
  });
});