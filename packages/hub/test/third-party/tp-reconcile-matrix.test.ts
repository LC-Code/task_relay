/**
 * 第三方验收 E：对账全分支判定表 E2E（client-connection §1.5 ② 判定表逐分支 + ④派发排除清单
 * + flush 归属复查；architecture §3 pending→running / flush 落点 / waiting_confirm 保持）。
 * 每条分支：构造 Hub 侧状态 → agent hello 申报 → 断言 DB 终态与下行帧。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './helpers.js';
import {
  agentHello,
  agentHelloCapture,
  authHeader,
  collect,
  connectUser,
  getTicket,
  loginToken,
  mkAgent,
  mkProject,
  mkTask,
  mkUser,
  once,
  sendJson,
  sleep,
  startCtx,
  statusOf,
  stopCtx,
} from './helpers.js';
import { assignTask, insertMessage, updateTaskStatus } from '../../src/db/index.js';

let ctx: Ctx;
let idA: number;
let proj: { id: number };
let token: string;
let tokA: string;

/** 每分支独立 agent/project，杜绝派发互扰 */
function freshStack(title = 's') {
  const ag = mkAgent(ctx.db, idA, proj.id);
  const t = mkTask(ctx.db, idA, proj.id, title);
  return { ag, t };
}

function setStatus(t: { id: number }, status: string, agentId?: number) {
  if (agentId !== undefined) assignTask(ctx.db, t.id, idA, agentId);
  const path: Record<string, string[]> = {
    pending: [],
    assigned: ['assigned'],
    running: ['assigned', 'running'],
    waiting_confirm: ['assigned', 'running', 'waiting_confirm'],
    done: ['assigned', 'running', 'done'],
    failed: ['assigned', 'running', 'failed'],
    cancelled: ['assigned', 'running', 'cancelled'],
    interrupted: ['assigned', 'running', 'interrupted'],
  };
  let cur = 'pending';
  for (const next of path[status]!) {
    updateTaskStatus(ctx.db, t.id, idA, [cur], next);
    cur = next;
  }
}

beforeAll(async () => {
  ctx = await startCtx('recon');
  idA = mkUser(ctx.db, 'recon-a@tp.test').id;
  proj = mkProject(ctx.db, idA, '/home/r/proj');
  token = mkAgent(ctx.db, idA, proj.id).token;
  tokA = await loginToken(ctx.app, 'recon-a@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

describe('E1 running_tasks × Hub 状态全分支', () => {
  it('× pending（看门狗回退形态：agent_id 保留作派发审计）→ 置 running 且记 started_at', async () => {
    const { ag, t } = freshStack('r-pending');
    assignTask(ctx.db, t.id, idA, ag.agent.id);
    ctx.db.prepare("UPDATE tasks SET status = 'pending' WHERE id = ?").run(t.id); // scan.ts 新语义：回退保留 agent_id
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id, running_tasks: [t.public_id] });
    await sleep(300);
    expect(statusOf(ctx.db, t.id)).toBe('running');
    const row = ctx.db.prepare('SELECT started_at FROM tasks WHERE id = ?').get(t.id) as { started_at: string | null };
    expect(row.started_at, 'started_at recorded').toBeTruthy();
    ws.close();
  });

  it('[SPEC] × pending（从未派发，agent_id NULL，无审计记录）→ 归属不匹配拒绝，状态不变', async () => {
    // cc §1.5 ②：running_tasks×pending → 归属校验（Hub 派发/started 审计记录匹配该 agent）。
    // 从未派发过的任务不存在任何匹配审计记录 → 应拒绝，不得仅凭同用户申报翻 running。
    const t = mkTask(ctx.db, idA, proj.id, 'r-pending-noaudit');
    const { ws, frames } = await agentHelloCapture(ctx.port, token, { project_id: proj.id, running_tasks: [t.public_id] }, 600);
    expect(statusOf(ctx.db, t.id), 'pending without dispatch audit must not flip to running').not.toBe('running');
    const reject = frames.find((f) => f.type === 'reconcile_reject' && f.task_id === t.public_id);
    expect(reject, 'ownership_mismatch reject frame').toMatchObject({ reason: 'ownership_mismatch' });
    ws.close();
  });

  it('× assigned → 置 running', async () => {
    const { ag, t } = freshStack('r-assigned');
    setStatus(t, 'assigned', ag.agent.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id, running_tasks: [t.public_id] });
    await sleep(300);
    expect(statusOf(ctx.db, t.id)).toBe('running');
    ws.close();
  });

  it('× running → 保持 running（幂等）', async () => {
    const { ag, t } = freshStack('r-running');
    setStatus(t, 'running', ag.agent.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id, running_tasks: [t.public_id] });
    await sleep(300);
    expect(statusOf(ctx.db, t.id)).toBe('running');
    ws.close();
  });

  it('× interrupted → 置 running（对账恢复）', async () => {
    const { ag, t } = freshStack('r-interrupted');
    setStatus(t, 'interrupted', ag.agent.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id, running_tasks: [t.public_id] });
    await sleep(300);
    expect(statusOf(ctx.db, t.id)).toBe('running');
    ws.close();
  });

  it('× waiting_confirm → 保持等待（answer 后恢复，不翻状态）', async () => {
    const { ag, t } = freshStack('r-waiting');
    setStatus(t, 'waiting_confirm', ag.agent.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id, running_tasks: [t.public_id] });
    await sleep(300);
    expect(statusOf(ctx.db, t.id)).toBe('waiting_confirm');
    ws.close();
  });

  it('× done / cancelled / failed → reconcile_reject(terminal_state)', async () => {
    for (const st of ['done', 'cancelled', 'failed'] as const) {
      const { ag, t } = freshStack(`r-${st}`);
      setStatus(t, st, ag.agent.id);
      const { ws, frames } = await agentHelloCapture(ctx.port, ag.token, { project_id: proj.id, running_tasks: [t.public_id] }, 600);
      const reject = frames.find((f) => f.type === 'reconcile_reject' && f.task_id === t.public_id);
      expect(reject, `reject ${st}`).toMatchObject({ reason: 'terminal_state' });
      expect(statusOf(ctx.db, t.id), st).toBe(st);
      ws.close();
    }
  });

  it('× 不存在 → reconcile_reject(not_found)', async () => {
    const { ws, frames } = await agentHelloCapture(ctx.port, token, { project_id: proj.id, running_tasks: ['T-99999999'] }, 600);
    const reject = frames.find((f) => f.type === 'reconcile_reject' && f.task_id === 'T-99999999');
    expect(reject).toMatchObject({ reason: 'not_found' });
    ws.close();
  });
});

describe('E2 completed_pending × Hub 状态 + 派发排除清单', () => {
  it('× 终态 → reject(terminal_state)；× 不存在 → reject(not_found)', async () => {
    const { ag, t } = freshStack('cp-done');
    setStatus(t, 'done', ag.agent.id);
    const r1 = await agentHelloCapture(ctx.port, ag.token, { project_id: proj.id, completed_pending: [t.public_id] }, 600);
    const reject = r1.frames.find((f) => f.type === 'reconcile_reject' && f.task_id === t.public_id);
    expect(reject).toMatchObject({ reason: 'terminal_state' });
    r1.ws.close();

    const r2 = await agentHelloCapture(ctx.port, ag.token, { project_id: proj.id, completed_pending: ['T-99999998'] }, 600);
    const reject2 = r2.frames.find((f) => f.type === 'reconcile_reject');
    expect(reject2).toMatchObject({ task_id: 'T-99999998', reason: 'not_found' });
    r2.ws.close();
  });

  it('× 非终态（回退 pending，agent_id 保留）→ 待终态确认：flush 前禁止派发；flush complete 到达 → 落 done', async () => {
    // T1 = 曾派发本 agent 后回退 pending（agent_id 保留）；申报 completed_pending → 待终态确认，禁派；
    // T2 = 正常 pending → 应被派发。flush complete 到达（归属复查通过）→ pending→done（主表 flush 落点）。
    const { ag, t: t1 } = freshStack('cp-t1');
    assignTask(ctx.db, t1.id, idA, ag.agent.id);
    ctx.db.prepare("UPDATE tasks SET status = 'pending' WHERE id = ?").run(t1.id);
    const t2 = mkTask(ctx.db, idA, proj.id, 'cp-t2');
    const { ws, frames } = await agentHelloCapture(ctx.port, ag.token, { project_id: proj.id, completed_pending: [t1.public_id] }, 800);
    const assigns = frames.filter((f) => f.type === 'assign').map((f) => f.task_id);
    expect(assigns, 'T2 dispatched, T1 excluded until flush').toEqual([t2.public_id]);
    sendJson(ws, { type: 'complete', task_id: t1.public_id, session_id: 'sid-f', result: 'flushed' });
    await sleep(400);
    expect(statusOf(ctx.db, t1.id)).toBe('done');
    const row = ctx.db.prepare('SELECT result_summary FROM tasks WHERE id = ?').get(t1.id) as { result_summary: string | null };
    expect(row.result_summary).toBe('flushed');
    ws.close();
  }, 15000);

  it('conformance：ignored 帧（重复 assign 留痕）被接受不崩溃', async () => {
    const { ag } = freshStack();
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'ignored', task_id: 'T-1', reason: 'already_running' });
    sendJson(ws, { type: 'cancelled_ack', task_id: 'T-2', killed: true });
    sendJson(ws, { type: 'ping' });
    const pong = await once(ws, (m) => m.type === 'pong', 'pong after ignored', 2500);
    expect(pong.type).toBe('pong');
    ws.close();
  });
});

describe('E3 assign 帧形状与上下文烘入（architecture §4.2/§5；v2.2 M2/M5）', () => {
  it('assign 帧无 permission_mode；followup 任务 prompt 烘入源摘要+最近消息', async () => {
    // 专用 project，隔离其它用例的派发互扰
    const proj2 = mkProject(ctx.db, idA, '/home/r/e3a');
    // 源任务（done，带摘要与线程消息）
    const src = mkTask(ctx.db, idA, proj2.id, 'src-task');
    setStatus(src, 'done');
    ctx.db.prepare('UPDATE tasks SET result_summary = ? WHERE id = ?').run('源任务结论 SUMMARY-MARK', src.id);
    insertMessage(ctx.db, { task_id: src.id, author_type: 'agent', author_id: null, kind: 'result', content: 'MSG-MARK 线程内容', options: null, meta: null });
    // 接续任务（WS 主路径：Hub 烘 prompt）
    const child = mkTask(ctx.db, idA, proj2.id, 'child-task');
    ctx.db.prepare('UPDATE tasks SET followup_of = ? WHERE id = ?').run(src.id, child.id);
    const ag = mkAgent(ctx.db, idA, proj2.id);
    const { ws, frames } = await agentHelloCapture(ctx.port, ag.token, { project_id: proj2.id }, 800);
    const assign = frames.find((f) => f.type === 'assign' && f.task_id === child.public_id);
    expect(assign, 'child assign frame').toBeTruthy();
    expect(assign).not.toHaveProperty('permission_mode');
    // auto_commit_push 为契约演进新增字段（docs/bugreport-agent-auto-commit-push.md §4）：agent 据此条件提交
    const allowedKeys = new Set(['type', 'task_id', 'prompt', 'workdir', 'session_id', 'timeout_s', 'max_budget_usd', 'auto_commit_push']);
    for (const k of Object.keys(assign)) expect(allowedKeys.has(k), `unexpected key ${k}`).toBe(true);
    expect(typeof assign.auto_commit_push).toBe('boolean');
    const prompt = String(assign.prompt);
    expect(prompt, 'source summary baked').toContain('SUMMARY-MARK');
    expect(prompt, 'recent thread message baked').toContain('MSG-MARK');
    expect(prompt, 'source ref baked').toContain(src.public_id);
    expect(prompt, 'source title baked').toContain('src-task');
    expect(assign.workdir).toBe('/home/r/e3a');
    ws.close();
  }, 15000);

  it('conformance：timeout_s/max_budget_usd 经 assign 帧下发（wire 命名 timeout_s）', async () => {
    const proj3 = mkProject(ctx.db, idA, '/home/r/e3b');
    const t = mkTask(ctx.db, idA, proj3.id, 'params');
    ctx.db.prepare('UPDATE tasks SET timeout_s = 600, max_budget_usd = 2.5 WHERE id = ?').run(t.id);
    const ag = mkAgent(ctx.db, idA, proj3.id, 1);
    const { ws, frames } = await agentHelloCapture(ctx.port, ag.token, { project_id: proj3.id }, 800);
    const assign = frames.find((f) => f.type === 'assign' && f.task_id === t.public_id);
    expect(assign, 'params assign frame').toBeTruthy();
    expect(assign?.timeout_s).toBe(600);
    expect(assign?.max_budget_usd).toBe(2.5);
    ws.close();
  });
});

describe('E4 补传/事件通道（client-connection §1.5 ③；conformance）', () => {
  it('event_batch 按 seq 幂等落库；GET events after_seq 有序补传', async () => {
    const { ag, t } = freshStack('ev');
    setStatus(t, 'assigned', ag.agent.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'started', task_id: t.public_id, session_id: 'sid-e' });
    await sleep(200);
    sendJson(ws, {
      type: 'event_batch',
      task_id: t.public_id,
      events: [
        { seq: 2, type: 'text', payload: { text: 'c' } },
        { seq: 0, type: 'text', payload: { text: 'a' } },
        { seq: 1, type: 'tool_use', payload: { tool: 'Bash' } },
        { seq: 1, type: 'tool_use', payload: { tool: 'DUP' } }, // 重复 seq 幂等
      ],
    });
    await sleep(300);
    const r = await ctx.app.inject({ method: 'GET', url: `/api/tasks/${t.public_id}/events?after_seq=1`, headers: authHeader(tokA) });
    const events = r.json().events as Array<{ seq: number }>;
    expect(events.map((e) => e.seq)).toEqual([2]);
    const all = (ctx.db.prepare('SELECT seq FROM task_events WHERE task_id = ? ORDER BY seq').all(t.id) as Array<{ seq: number }>).map((e) => e.seq);
    expect(all).toEqual([0, 1, 2]);
    ws.close();
  }, 15000);

  it('非法帧（strict 多余键/未知 type）被丢弃不崩溃，连接保持', async () => {
    const { ag } = freshStack();
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    ws.send(JSON.stringify({ type: 'ping', extra: 1 })); // strict 违例
    ws.send(JSON.stringify({ type: 'bogus_frame' })); // 未知 type
    ws.send('not json at all');
    sendJson(ws, { type: 'ping' });
    const pong = await once(ws, (m) => m.type === 'pong', 'pong after garbage', 2500);
    expect(pong.type).toBe('pong');
    expect(ws.readyState).toBe(1);
    ws.close();
  });
});

describe('E5 ASK 问答环端到端（PRD F4/S2 主流程；cc §4 时序；arch §3 waiting_confirm 入口/出口）', () => {
  it('派发→started→question 上行→waiting_confirm+question 消息落库+用户推送→答复→running+answer 下行帧', async () => {
    const proj = mkProject(ctx.db, idA, '/home/r/askloop');
    const ag = mkAgent(ctx.db, idA, proj.id);
    const t = mkTask(ctx.db, idA, proj.id, 'ask-loop');
    const { ws, frames } = await agentHelloCapture(ctx.port, ag.token, { project_id: proj.id }, 800);
    const assign = frames.find((f) => f.type === 'assign' && f.task_id === t.public_id);
    expect(assign, 'assign frame').toBeTruthy();
    sendJson(ws, { type: 'started', task_id: t.public_id, session_id: 'sid-a' });
    await sleep(250);
    expect(statusOf(ctx.db, t.id)).toBe('running');

    // 用户 WS：先挂收集器再触发 ASK（推送竞态防护）
    const userWs = await connectUser(ctx.port, await getTicket(ctx.app, tokA));
    const userPushesP = collect(userWs, 2000);

    // ASK 上行帧（PRD F4：最终输出层确认后上行 question+options，不发 complete）
    sendJson(ws, { type: 'question', task_id: t.public_id, content: '选哪个?', options: ['A', 'B'] });
    await sleep(350);
    expect(statusOf(ctx.db, t.id)).toBe('waiting_confirm');
    const qRow = ctx.db
      .prepare("SELECT kind, content, options_json, author_type FROM messages WHERE task_id = ? AND kind = 'question' ORDER BY id DESC LIMIT 1")
      .get(t.id) as { kind: string; content: string; options_json: string | null; author_type: string } | undefined;
    expect(qRow, 'question message persisted').toMatchObject({ kind: 'question', content: '选哪个?', author_type: 'agent' });
    expect(JSON.parse(qRow!.options_json ?? 'null')).toEqual(['A', 'B']);

    const pushes = await userPushesP;
    expect(pushes.some((p) => p.type === 'task.message'), 'task.message push').toBe(true);
    expect(pushes.some((p) => p.type === 'task.status' && p.status === 'waiting_confirm'), 'task.status push').toBe(true);

    // 用户答复 → waiting_confirm→running + answer 下行帧（Agent 恢复执行依据）
    const agentFramesP = collect(ws, 1500);
    const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/messages`, headers: authHeader(tokA), payload: { content: 'B' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().answered).toBe(true);
    expect(statusOf(ctx.db, t.id)).toBe('running');
    const agentFrames = await agentFramesP;
    const answer = agentFrames.find((f) => f.type === 'answer' && f.task_id === t.public_id);
    expect(answer, 'answer downlink frame').toBeTruthy();
    expect(answer?.option).toBe('B');
    expect(typeof answer?.message_id).toBe('number');

    // 答复后 complete 正常落 done（问答环闭环）
    sendJson(ws, { type: 'complete', task_id: t.public_id, session_id: 'sid-a', result: 'done-after-ask' });
    await sleep(350);
    expect(statusOf(ctx.db, t.id)).toBe('done');
    ws.close();
    userWs.close();
  }, 25000);
});