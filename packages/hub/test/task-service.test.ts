import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  appendTaskEvent,
  createAgent,
  createProject,
  createTask,
  createUser,
  insertMessage,
  openDatabase,
  updateTaskStatus,
  type HubDb,
} from '../src/db/index.js';
import {
  answerQuestion,
  buildAssignPrompt,
  cancelTask,
  createTaskForUser,
  dispatchNext,
  handleComplete,
  handleFail,
  handleLiveDiff,
  handleStarted,
  LANGUAGE_DISCIPLINE_BLOCK,
  listEventsAfter,
  requeueTask,
  SUMMARY_DISCIPLINE_BLOCK,
} from '../src/services/task-service.js';

let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-ts-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

function stack() {
  const u = createUser(db, { email: 'u@b.co', password_hash: 'h', name: 'u', role: 'user', status: 'active' });
  const other = createUser(db, { email: 'o@b.co', password_hash: 'h', name: 'o', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'proj', repo_path: '/home/u/proj', base_branch: 'main' });
  const agent = createAgent(db, {
    user_id: u.id, project_id: p.id, name: 'a1', token_hash: 'h1', key_mask: 'm',
    allowed_workdirs: ['/home/u'], max_concurrency: 1,
  });
  return { u, other, p, agent };
}

const mk = (userId: number, projectId: number, title = 't', extra: Parameters<typeof createTask>[1] = {}) =>
  createTask(db, {
    user_id: userId, project_id: projectId, title, description: '描述正文', priority: 'medium',
    permission_mode: null, timeout_s: 600, max_budget_usd: 2, auto_commit_push: 1,
    followup_of: null, parent_source: null, ...extra,
  });

describe('createTaskForUser（IDOR 总规则）', () => {
  it('合法创建；项目非本人 404 语义；followup 非本人 404 语义', () => {
    const { u, other, p } = stack();
    const ok = createTaskForUser(db, u.id, { project_id: p.id, title: 'x' });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.task.public_id).toMatch(/^T-/);
    const badProject = createTaskForUser(db, other.id, { project_id: p.id, title: 'x' });
    expect(badProject).toEqual({ ok: false, code: 'project_not_found' });
    const src = mk(u.id, p.id, 'src');
    // other 自有项目才能独立触发 source 归属检查（项目检查在前）
    const pOther = createProject(db, { user_id: other.id, name: 'po', repo_path: '/o', base_branch: 'm' });
    const badFollowup = createTaskForUser(db, other.id, { project_id: pOther.id, title: 'y', followup_of: src.public_id });
    expect(badFollowup).toEqual({ ok: false, code: 'source_not_found' });
    const goodFollowup = createTaskForUser(db, u.id, { project_id: p.id, title: 'y', followup_of: src.public_id });
    expect(goodFollowup.ok).toBe(true);
  });
});

describe('buildAssignPrompt（上下文烘入）', () => {
  it('无接续时=描述+可视化验收指令块；有 followup 时含源摘要与最近消息', () => {
    const { u, p } = stack();
    const plain = mk(u.id, p.id);
    const plainPrompt = buildAssignPrompt(db, plain);
    expect(plainPrompt).toContain('描述正文');
    // 可视化验收块：所有 assign prompt 统一追加（完成后实测+效果图回传）
    expect(plainPrompt).toContain('可视化验收');
    expect(plainPrompt).toContain('TASK_RELAY_FILE');
    expect(plainPrompt).toContain('.taskrelay/screenshots');
    // 语言纪律块（T-97）：所有 assign prompt 末尾统一追加（线程回复统一简体中文叙述）
    expect(plainPrompt).toContain(LANGUAGE_DISCIPLINE_BLOCK);
    expect(plainPrompt).toContain('简体中文');
    expect(plainPrompt.indexOf('【语言纪律')).toBeGreaterThan(plainPrompt.indexOf('【可视化验收')); // 语言块置末尾
    const src = mk(u.id, p.id, 'src');
    updateTaskStatus(db, src.id, u.id, ['pending'], 'done');
    db.prepare('UPDATE tasks SET result_summary = ? WHERE id = ?').run('源任务完成总结'.repeat(100), src.id);
    insertMessage(db, { task_id: src.id, author_type: 'agent', author_id: null, kind: 'result', content: '源线程最近消息', options: null, meta: null });
    const child = mk(u.id, p.id, 'child', { followup_of: src.id }); // followup_of 列为内部 id（FK）
    const prompt = buildAssignPrompt(db, child);
    expect(prompt).toContain('描述正文');
    expect(prompt).toContain(src.public_id);
    expect(prompt).toContain('源线程最近消息');
    expect(prompt).toContain('可视化验收'); // followup 同样追加验收块
    expect(prompt.length).toBeLessThan(4000); // 截断生效
  });
});

describe('buildAssignPrompt（标题烘入：仅标题任务可被有意义执行）', () => {
  const mkRaw = (userId: number, projectId: number, title: string, description: string | null) =>
    createTask(db, {
      user_id: userId, project_id: projectId, title, description, priority: 'medium',
      permission_mode: null, timeout_s: 600, max_budget_usd: 2, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });

  it('仅标题任务（无描述、无聊天、非接续）：prompt 含标题行，【本次要做】兜底为标题且非空', () => {
    const { u, p } = stack();
    const t = mkRaw(u.id, p.id, '修复登录页样式', null);
    const prompt = buildAssignPrompt(db, t);
    // 标题行恒定烘入（【任务】T-xxx · 标题，Agent 始终有任务名语境）
    expect(prompt).toContain(`【任务】${t.public_id} · 修复登录页样式`);
    // 描述为 null → 【本次要做】内容兜底为标题，不出现空指令块（assign 帧 prompt.min(1) 恒满足）
    expect(prompt).toContain('【本次要做】\n修复登录页样式');
    // 既有追加块行为不回归（探索纪律 / 可视化验收 / 语言纪律）
    expect(prompt).toContain('探索纪律');
    expect(prompt).toContain('可视化验收');
    expect(prompt).toContain(LANGUAGE_DISCIPLINE_BLOCK);
  });

  it('描述为纯空白：同样兜底为标题（不出现空指令块）', () => {
    const { u, p } = stack();
    const t = mkRaw(u.id, p.id, '整理 README', '  \n ');
    const prompt = buildAssignPrompt(db, t);
    expect(prompt).toContain(`【任务】${t.public_id} · 整理 README`);
    expect(prompt).toContain('【本次要做】\n整理 README');
  });

  it('有描述任务：prompt 同时含标题行与描述全文，标题行位于【本次要做】之前', () => {
    const { u, p } = stack();
    const t = mk(u.id, p.id, '新的活'); // mk 缺省 description: '描述正文'
    const prompt = buildAssignPrompt(db, t);
    expect(prompt).toContain(`【任务】${t.public_id} · 新的活`);
    expect(prompt).toContain('描述正文');
    expect(prompt.indexOf(`【任务】${t.public_id}`)).toBeLessThan(prompt.indexOf('【本次要做】'));
    // 既有上下文块（纪律块）行为不回归
    expect(prompt).toContain('探索纪律');
  });

  it('派发链路：仅标题任务的 assign payload prompt 含标题行且【本次要做】非空（prompt.min(1) 恒满足）', () => {
    const { u, p, agent } = stack();
    const t = mkRaw(u.id, p.id, '检查部署文档', null);
    const payload = dispatchNext(db, agent.id);
    expect(payload?.task_id).toBe(t.public_id);
    expect(payload?.prompt).toContain(`【任务】${t.public_id} · 检查部署文档`);
    expect(payload?.prompt).toContain('【本次要做】\n检查部署文档');
    expect((payload?.prompt ?? '').length).toBeGreaterThan(0);
  });

  it('接续任务：标题行与源任务摘要块并存（标题行在前，源摘要照常烘入）', () => {
    const { u, p } = stack();
    const src = mk(u.id, p.id, 'src');
    updateTaskStatus(db, src.id, u.id, ['pending'], 'done');
    const child = mk(u.id, p.id, 'child', { followup_of: src.id }); // followup_of 列为内部 id（FK）
    const prompt = buildAssignPrompt(db, child);
    expect(prompt).toContain(`【任务】${child.public_id} · child`);
    expect(prompt).toContain('源任务摘要');
    expect(prompt.indexOf(`【任务】${child.public_id}`)).toBeLessThan(prompt.indexOf('【源任务摘要'));
  });
});

describe('dispatchNext（并发派发 + workdir 来源）', () => {
  it('并发 1：首派成功；running 后不再派；fail 释放后可派下一单', () => {
    const { u, p, agent } = stack();
    const t1 = mk(u.id, p.id, 'one');
    const t2 = mk(u.id, p.id, 'two');
    const first = dispatchNext(db, agent.id);
    expect(first?.task_id).toBe(t1.public_id);
    expect(first?.workdir).toBe('/home/u/proj');
    expect(first?.prompt).toContain('描述正文');
    expect(first?.timeout_s).toBe(600);
    expect(first?.max_budget_usd).toBe(2);
    expect(dispatchNext(db, agent.id)).toBeNull(); // 并发 1 占满
    expect(handleStarted(db, t1.public_id, 'sid-1')).toMatchObject({ ok: true });
    expect(dispatchNext(db, agent.id)).toBeNull();
    expect(handleFail(db, t1.public_id, 'timeout')).toMatchObject({ ok: true });
    const second = dispatchNext(db, agent.id);
    expect(second?.task_id).toBe(t2.public_id);
  });

  it('并发 2：可连派两单', () => {
    const { u, p } = stack();
    const a2 = createAgent(db, { user_id: u.id, project_id: p.id, name: 'a2', token_hash: 'h2', key_mask: 'm', allowed_workdirs: ['/home/u'], max_concurrency: 2 });
    mk(u.id, p.id, 'one');
    mk(u.id, p.id, 'two');
    expect(dispatchNext(db, a2.id)?.task_id).toMatch(/^T-/);
    expect(dispatchNext(db, a2.id)?.task_id).toMatch(/^T-/);
    expect(dispatchNext(db, a2.id)).toBeNull();
  });

  it('跨项目不派：agent 项目与任务项目不同时 null', () => {
    const { u, agent } = stack();
    const p2 = createProject(db, { user_id: u.id, name: 'other', repo_path: '/home/u/other', base_branch: 'm' });
    mk(u.id, p2.id);
    expect(dispatchNext(db, agent.id)).toBeNull();
  });
});

describe('handleStarted/Complete/Fail（主表+终止守卫）', () => {
  it('started 仅 assigned 可转；pending 转拒', () => {
    const { u, p, agent } = stack();
    const t = mk(u.id, p.id);
    expect(handleStarted(db, t.public_id, 'sid')).toEqual({ ok: false, code: 'bad_transition' });
    dispatchNext(db, agent.id);
    expect(handleStarted(db, t.public_id, 'sid')).toMatchObject({ ok: true });
    expect(handleStarted(db, t.public_id, 'sid2')).toEqual({ ok: false, code: 'bad_transition' });
  });

  it('complete 落 done 并写 result/cost/usage/diff/commits；terminal 后拒绝', () => {
    const { u, p, agent } = stack();
    const t = mk(u.id, p.id);
    dispatchNext(db, agent.id);
    handleStarted(db, t.public_id, 'sid');
    const done = handleComplete(db, t.public_id, {
      session_id: 'sid', result: '正文', cost_usd: 0.5, model_usage: { m: 1 }, num_turns: 3,
      diff: 'diff --git', commits: [{ sha: 'abcdef1', message: 'm' }],
    });
    expect(done).toMatchObject({ ok: true });
    const row = db.prepare('SELECT status, result_summary, cost_usd, model_usage_json, num_turns, diff_snapshot, commits_json, finished_at FROM tasks WHERE public_id = ?').get(t.public_id) as Record<string, unknown>;
    expect(row.status).toBe('done');
    expect(row.result_summary).toBe('正文');
    expect(row.cost_usd).toBe(0.5);
    expect(JSON.parse(row.model_usage_json as string)).toEqual({ m: 1 });
    expect(row.num_turns).toBe(3);
    expect(row.diff_snapshot).toBe('diff --git');
    expect(row.finished_at).toBeTruthy();
    expect(handleComplete(db, t.public_id, { session_id: 'sid', result: 'late' })).toEqual({ ok: false, code: 'terminal_state' });
  });

  it('waiting_confirm 收 complete → done（问题作废）', () => {
    const { u, p, agent } = stack();
    const t = mk(u.id, p.id);
    dispatchNext(db, agent.id);
    handleStarted(db, t.public_id, 'sid');
    updateTaskStatus(db, t.id, u.id, ['running'], 'waiting_confirm');
    expect(handleComplete(db, t.public_id, { session_id: 'sid', result: 'r' })).toMatchObject({ ok: true });
    expect((db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as { status: string }).status).toBe('done');
  });

  it('fail 写 reason/error；中断态可 fail', () => {
    const { u, p, agent } = stack();
    const t = mk(u.id, p.id);
    dispatchNext(db, agent.id);
    handleStarted(db, t.public_id, 'sid');
    expect(handleFail(db, t.public_id, 'workdir_dirty', '详情')).toMatchObject({ ok: true });
    const row = db.prepare('SELECT status, error FROM tasks WHERE id = ?').get(t.id) as { status: string; error: string };
    expect(row.status).toBe('failed');
    expect(row.error).toContain('workdir_dirty');
  });

  it('不存在任务 → not_found', () => {
    expect(handleStarted(db, 'T-99999', 's')).toEqual({ ok: false, code: 'not_found' });
    expect(handleComplete(db, 'T-99999', { session_id: 's', result: 'r' })).toEqual({ ok: false, code: 'not_found' });
  });
});

describe('cancel / answer / requeue', () => {
  it('cancel：running→cancelled 且 wasRunning；done→not_cancellable；跨用户→not_found', () => {
    const { u, other, p, agent } = stack();
    const t = mk(u.id, p.id);
    dispatchNext(db, agent.id);
    handleStarted(db, t.public_id, 'sid');
    const c = cancelTask(db, t.public_id, u.id);
    expect(c).toMatchObject({ ok: true, wasRunning: true, agent_id: agent.id });
    const t2 = mk(u.id, p.id, 't2');
    dispatchNext(db, agent.id);
    handleStarted(db, t2.public_id, 's');
    updateTaskStatus(db, t2.id, u.id, ['running'], 'done');
    expect(cancelTask(db, t2.public_id, u.id)).toEqual({ ok: false, code: 'not_cancellable' });
    const t3 = mk(u.id, p.id, 't3');
    expect(cancelTask(db, t3.public_id, other.id)).toEqual({ ok: false, code: 'not_found' });
  });

  it('answer：waiting_confirm→running 且消息标记 answered；非等待态拒绝', () => {
    const { u, p, agent } = stack();
    const t = mk(u.id, p.id);
    dispatchNext(db, agent.id);
    handleStarted(db, t.public_id, 'sid');
    const q = insertMessage(db, { task_id: t.id, author_type: 'agent', author_id: null, kind: 'question', content: '选哪个', options: ['A', 'B'], meta: null });
    updateTaskStatus(db, t.id, u.id, ['running'], 'waiting_confirm');
    // 等待态下 bogus 消息 id → message_not_found（先于成功答复检查，此时仍在等待态）
    expect(answerQuestion(db, t.public_id, u.id, q.id + 100)).toEqual({ ok: false, code: 'message_not_found' });
    expect(answerQuestion(db, t.public_id, u.id, q.id, 'A')).toEqual({ ok: true });
    const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as { status: string };
    expect(row.status).toBe('running');
    const msg = db.prepare('SELECT meta_json FROM messages WHERE id = ?').get(q.id) as { meta_json: string };
    expect(JSON.parse(msg.meta_json)).toMatchObject({ answered: true, answered_option: 'A' });
  });

  it('answer 非 waiting_confirm 态拒绝', () => {
    const { u, p } = stack();
    const t = mk(u.id, p.id);
    const q = insertMessage(db, { task_id: t.id, author_type: 'agent', author_id: null, kind: 'question', content: 'q', options: null, meta: null });
    expect(answerQuestion(db, t.public_id, u.id, q.id)).toEqual({ ok: false, code: 'not_waiting' });
  });

  it('requeue：interrupted→pending；running→拒绝', () => {
    const { u, p, agent } = stack();
    const t = mk(u.id, p.id);
    dispatchNext(db, agent.id);
    handleStarted(db, t.public_id, 'sid');
    expect(requeueTask(db, t.public_id, u.id)).toEqual({ ok: false, code: 'bad_transition' });
    updateTaskStatus(db, t.id, u.id, ['running'], 'interrupted');
    expect(requeueTask(db, t.public_id, u.id)).toEqual({ ok: true });
    expect((db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as { status: string }).status).toBe('pending');
  });
});

describe('事件补传游标', () => {
  it('listEventsAfter 按 seq 有序且过滤 after', () => {
    const { u, p } = stack();
    const t = mk(u.id, p.id);
    appendTaskEvent(db, t.id, 0, 'text', { text: 'a' });
    appendTaskEvent(db, t.id, 1, 'tool_use', { tool: 'Bash' });
    appendTaskEvent(db, t.id, 2, 'text', { text: 'c' });
    expect(listEventsAfter(db, t.public_id, 1).map((e) => e.seq)).toEqual([2]);
    expect(listEventsAfter(db, t.public_id, -1).map((e) => e.type)).toEqual(['text', 'tool_use', 'text']);
    expect(listEventsAfter(db, 'T-99999', -1)).toEqual([]);
  });
});

describe('buildAssignPrompt（T-8：探索纪律 + Hub 级执行记录）', () => {
  const doneTask = (userId: number, projectId: number, title: string, summary: string, commits?: Array<{ sha: string; message: string }>) => {
    const t = mk(userId, projectId, title);
    updateTaskStatus(db, t.id, userId, ['pending'], 'done');
    db.prepare('UPDATE tasks SET result_summary = ?, commits_json = ? WHERE id = ?')
      .run(summary, commits ? JSON.stringify(commits) : null, t.id);
    return t;
  };

  it('新任务 prompt 烘入探索纪律块与项目近期执行记录', () => {
    const { u, p } = stack();
    const done = doneTask(u.id, p.id, '已完成的活', '看板式布局改造完成', [{ sha: 'abc1234def', message: 'feat: x' }]);
    const fresh = mk(u.id, p.id, '新的活');
    const prompt = buildAssignPrompt(db, fresh);
    expect(prompt).toContain('描述正文');
    // 探索纪律块：所有 assign prompt 统一追加（防新会话通读全项目）
    expect(prompt).toContain('探索纪律');
    expect(prompt).toContain('TASK_RELAY_ASK'); // 纪律引用提问标记机制（找不到入口时提问而非盲读）
    // Hub 级执行记录块：近期终态任务入列（断言块头，避免与纪律块中的交叉引用混淆）
    expect(prompt).toContain('【项目近期执行记录');
    expect(prompt).toContain(done.public_id);
    expect(prompt).toContain('看板式布局改造完成');
    expect(prompt).toContain('abc1234');
    // 两块并存且顺序：纪律块在可视化验收块之前
    expect(prompt).toContain('可视化验收');
    expect(prompt.indexOf('探索纪律')).toBeLessThan(prompt.indexOf('可视化验收'));
  });

  it('接续任务：执行记录排除源任务（避免与源摘要重复），保留其它记录', () => {
    const { u, p } = stack();
    const src = doneTask(u.id, p.id, 'src', '源任务专属总结XYZ');
    doneTask(u.id, p.id, 'other-done', '其它任务总结QWE');
    const child = mk(u.id, p.id, 'child', { followup_of: src.id }); // followup_of 列为内部 id（FK）
    const prompt = buildAssignPrompt(db, child);
    expect(prompt).toContain('源任务摘要');
    expect(prompt).toContain('【本次要做】');
    // 源总结只出现 1 次（源摘要块），执行记录块不重复烘入源任务
    expect((prompt.match(/源任务专属总结XYZ/g) ?? []).length).toBe(1);
    // 其它终态任务照常入执行记录块
    expect((prompt.match(/其它任务总结QWE/g) ?? []).length).toBe(1);
    expect(prompt).toContain('探索纪律');
    expect(prompt).toContain('可视化验收');
  });

  it('项目无终态历史时不烘入执行记录块', () => {
    const { u, p } = stack();
    const fresh = mk(u.id, p.id, 'first-ever');
    const prompt = buildAssignPrompt(db, fresh);
    expect(prompt).not.toContain('【项目近期执行记录'); // 纪律块含「项目近期执行记录」字样交叉引用，断言块头
    expect(prompt).toContain('探索纪律'); // 纪律块无条件追加
  });
});
describe('buildAssignPrompt（T-109：完成总结纪律块）', () => {
  it('所有 assign prompt 统一追加完成总结纪律块（四段 Markdown 分节 + 禁止过程复述）', () => {
    const { u, p } = stack();
    const t = mk(u.id, p.id);
    const prompt = buildAssignPrompt(db, t);
    expect(prompt).toContain(SUMMARY_DISCIPLINE_BLOCK);
    // 四段结构要点齐全：结论 / 根因（修问题类必写）/ 解决方式 / 改动与验证
    expect(prompt).toContain('### 结论');
    expect(prompt).toContain('### 根因');
    expect(prompt).toContain('修问题类任务必写');
    expect(prompt).toContain('### 解决方式');
    expect(prompt).toContain('### 改动与验证');
    // 禁止项：不复述执行过程、不贴测试数/覆盖率/命令日志（线程进度与执行记录已有）
    expect(prompt).toContain('复述执行过程');
    expect(prompt).toContain('贴测试数');
    // 块序：完成总结纪律在语言纪律块之前（语言块恒置末尾）
    expect(prompt.indexOf('【完成总结纪律')).toBeLessThan(prompt.indexOf('【语言纪律'));
  });

  it('接续任务同样追加完成总结纪律块（与既有上下文块并存不冲突）', () => {
    const { u, p } = stack();
    const src = mk(u.id, p.id, 'src');
    updateTaskStatus(db, src.id, u.id, ['pending'], 'done');
    db.prepare('UPDATE tasks SET result_summary = ? WHERE id = ?').run('源总结', src.id);
    const child = mk(u.id, p.id, 'child', { followup_of: src.id });
    const prompt = buildAssignPrompt(db, child);
    expect(prompt).toContain(SUMMARY_DISCIPLINE_BLOCK);
    expect(prompt).toContain('源总结'); // 既有源摘要烘入不回归
  });
});

describe('handleLiveDiff（T-79 乙执行中实时 diff）', () => {
  let stackN = 0;
  const runningTask = () => {
    stackN += 1;
    const s = (() => {
      const u = createUser(db, { email: `ld${stackN}@b.co`, password_hash: 'h', name: 'u', role: 'user', status: 'active' });
      const p = createProject(db, { user_id: u.id, name: 'proj', repo_path: '/home/u/proj', base_branch: 'main' });
      const agent = createAgent(db, {
        user_id: u.id, project_id: p.id, name: `a-ld${stackN}`, token_hash: `h-ld${stackN}`, key_mask: 'm',
        allowed_workdirs: ['/home/u'], max_concurrency: 1,
      });
      return { u, p, agent };
    })();
    const t = mk(s.u.id, s.p.id);
    db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(s.agent.id, t.id);
    updateTaskStatus(db, t.id, s.u.id, ['pending'], 'assigned');
    updateTaskStatus(db, t.id, s.u.id, ['assigned'], 'running');
    return { ...s, t };
  };
  const liveRow = (taskId: number) =>
    db.prepare('SELECT live_diff, live_diff_truncated, live_diff_at FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown>;

  it('运行中任务：覆盖式存 tasks.live_diff 三列；再上行覆盖（最新态非事件流水）', () => {
    const { t } = runningTask();
    expect(handleLiveDiff(db, t.public_id, 'diff v1', false)).toEqual({ ok: true });
    let row = liveRow(t.id);
    expect(row.live_diff).toBe('diff v1');
    expect(row.live_diff_truncated).toBe(0);
    expect(typeof row.live_diff_at).toBe('string');
    expect(handleLiveDiff(db, t.public_id, 'diff v2', true)).toEqual({ ok: true });
    row = liveRow(t.id);
    expect(row.live_diff).toBe('diff v2');
    expect(row.live_diff_truncated).toBe(1);
  });

  it('终态守卫：done/failed/cancelled 后拒绝（terminal_state）；非存在任务 not_found', () => {
    const { u, agent, t } = runningTask();
    expect(handleLiveDiff(db, 'T-99999', 'x', false)).toEqual({ ok: false, code: 'not_found' });
    expect(handleComplete(db, t.public_id, { session_id: 's', result: '完成', diff: 'final' }).ok).toBe(true);
    expect(handleLiveDiff(db, t.public_id, 'late', false)).toEqual({ ok: false, code: 'terminal_state' });
    // handleFail 路径同样清快照
    expect(handleLiveDiff(db, t.public_id, 'x', false)).toEqual({ ok: false, code: 'terminal_state' });
    const s2 = runningTask();
    expect(handleLiveDiff(db, s2.t.public_id, 'before-fail', false)).toEqual({ ok: true });
    expect(handleFail(db, s2.t.public_id, 'timeout', 'detail').ok).toBe(true);
    expect(liveRow(s2.t.id)).toMatchObject({ live_diff: null, live_diff_truncated: null, live_diff_at: null });
    // cancelTask 路径清快照
    const s3 = runningTask();
    expect(handleLiveDiff(db, s3.t.public_id, 'before-cancel', false)).toEqual({ ok: true });
    expect(cancelTask(db, s3.t.public_id, s3.u.id).ok).toBe(true);
    expect(liveRow(s3.t.id).live_diff).toBeNull();
    // requeue（cancelled→pending 重跑）重置列后新一轮可再上行
    expect(requeueTask(db, s3.t.public_id, s3.u.id).ok).toBe(true);
    expect(liveRow(s3.t.id).live_diff).toBeNull();
    expect(handleLiveDiff(db, s3.t.public_id, 'new-run', false)).toEqual({ ok: true });
    void agent;
  });
});
