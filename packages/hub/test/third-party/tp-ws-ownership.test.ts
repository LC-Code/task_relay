/**
 * 第三方验收 C：Agent WS 上行归属/对账/守卫对抗测试。
 * 规格来源：architecture §6「Agent 上行/上传/对账/轮询写入 task→agent→user 归属校验」；
 * review-findings-v1 H5（失陷 Agent 可对他人 task_id 注入事件/翻状态）；
 * client-connection §1.3（supersession 时机/hello 入库）、§1.5（对账全分支+归属复查）、
 * §5（迟到 complete/fail → reconcile_reject）、§6（answer 下行帧）；PRD F2/F3/S2。
 * 标注 [SPEC] 的用例断言文档行为；若失败 = 验收阻塞项（附文档定位）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { WSClient } from 'ws';
import type { Ctx } from './helpers.js';
import {
  agentHello,
  agentHelloCapture,
  authHeader,
  closedWith,
  collect,
  connectAgent,
  connectAgentRaw,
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
let idA: number; // 受害者用户
let idB: number; // 攻击者用户
let projA: { id: number };
let projB: { id: number };
let agentA: { id: number };
let tokenA: string;
let agentB: { id: number };
let tokenB: string;
let tokA: string;

const opened = (ws: WSClient): Promise<void> => new Promise((resolve) => ws.once('open', () => resolve()));

const HELLO_BASE = { hostname: 'h', version: '0.1.0', allowed_workdirs: [], max_concurrency: 1, running_tasks: [] as string[], completed_pending: [] as string[] };

beforeAll(async () => {
  ctx = await startCtx('wsown');
  const { db } = ctx;
  idA = mkUser(db, 'wsown-a@tp.test').id;
  idB = mkUser(db, 'wsown-b@tp.test').id;
  projA = mkProject(db, idA, '/home/a/proj');
  projB = mkProject(db, idB, '/home/b/proj');
  const agA = mkAgent(db, idA, projA.id);
  agentA = agA.agent;
  tokenA = agA.token;
  const agB = mkAgent(db, idB, projB.id);
  agentB = agB.agent;
  tokenB = agB.token;
  tokA = await loginToken(ctx.app, 'wsown-a@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

/** 每测试独立 agent+project（避免握手限速桶跨测试耗尽与派发互扰） */
function freshA(label: string) {
  const proj = mkProject(ctx.db, idA, `/home/a/${label}`);
  const ag = mkAgent(ctx.db, idA, proj.id);
  return { proj, ag };
}

function taskARunning(title = 'ra', agentId = agentA.id, projectId = projA.id): { id: number; public_id: string } {
  const t = mkTask(ctx.db, idA, projectId, title);
  assignTask(ctx.db, t.id, idA, agentId);
  updateTaskStatus(ctx.db, t.id, idA, ['assigned'], 'running');
  return t;
}

describe('C1 跨用户上行写归属校验（architecture §6 / v1 H5）', () => {
  it('[SPEC] B 的 agent 对 A 的 running 任务发 complete → 拒绝，A 任务状态/结果不变', async () => {
    const victim = taskARunning('victim-complete');
    const ws = await agentHello(ctx.port, tokenB, { project_id: projB.id });
    sendJson(ws, { type: 'complete', task_id: victim.public_id, session_id: 'evil', result: 'pwned' });
    await sleep(400);
    expect(statusOf(ctx.db, victim.id), 'victim task status must stay running').toBe('running');
    const row = ctx.db.prepare('SELECT result_summary FROM tasks WHERE id = ?').get(victim.id) as { result_summary: string | null };
    expect(row.result_summary).not.toBe('pwned');
    ws.close();
  });

  it('[SPEC] B 的 agent 对 A 的 running 任务发 fail → 拒绝，状态不变', async () => {
    const victim = taskARunning('victim-fail');
    const ws = await agentHello(ctx.port, tokenB, { project_id: projB.id });
    sendJson(ws, { type: 'fail', task_id: victim.public_id, reason: 'executor_error' });
    await sleep(400);
    expect(statusOf(ctx.db, victim.id), 'victim task status must stay running').toBe('running');
    ws.close();
  });

  it('[SPEC] B 的 agent 对 A 的 assigned 任务发 started → 拒绝（不得翻 running/写 session_id）', async () => {
    const victim = mkTask(ctx.db, idA, projA.id, 'victim-started');
    assignTask(ctx.db, victim.id, idA, agentA.id);
    const ws = await agentHello(ctx.port, tokenB, { project_id: projB.id });
    sendJson(ws, { type: 'started', task_id: victim.public_id, session_id: 'evil-sid' });
    await sleep(400);
    expect(statusOf(ctx.db, victim.id), 'victim task must stay assigned').toBe('assigned');
    const row = ctx.db.prepare('SELECT session_id FROM tasks WHERE id = ?').get(victim.id) as { session_id: string | null };
    expect(row.session_id, 'session_id must not be written by foreign agent').toBeNull();
    ws.close();
  });

  it('[SPEC] B 的 agent 向 A 的任务注入 event_batch → 拒绝（不得写 task_events）', async () => {
    const victim = taskARunning('victim-events');
    const ws = await agentHello(ctx.port, tokenB, { project_id: projB.id });
    sendJson(ws, { type: 'event_batch', task_id: victim.public_id, events: [{ seq: 0, type: 'text', payload: { text: '<script>evil</script>' } }] });
    await sleep(400);
    const n = (ctx.db.prepare('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?').get(victim.id) as { n: number }).n;
    expect(n, 'injected events must be rejected').toBe(0);
    ws.close();
  });

  it('[SPEC] 对账 running_tasks 申报他人 interrupted 任务 → ownership_mismatch 拒绝，状态不变', async () => {
    const victim = mkTask(ctx.db, idA, projA.id, 'victim-zombie-claim');
    updateTaskStatus(ctx.db, victim.id, idA, ['pending'], 'interrupted');
    const { ws, frames } = await agentHelloCapture(ctx.port, tokenB, { project_id: projB.id, running_tasks: [victim.public_id] }, 600);
    expect(statusOf(ctx.db, victim.id), 'foreign interrupted task must not be set running').toBe('interrupted');
    const reject = frames.find((f) => f.type === 'reconcile_reject' && f.task_id === victim.public_id);
    expect(reject, 'ownership_mismatch reject frame').toMatchObject({ reason: 'ownership_mismatch' });
    ws.close();
  });

  it('[SPEC] running_tasks×pending 归属校验须匹配派发 agent（Hub 派发/started 审计记录），非仅同用户', async () => {
    // 任务曾派给 ag1 但回退到 pending（看门狗新语义保留 agent_id 作派发审计）；
    // ag2（同用户、从未被派发过该任务）申报 running → 审计不匹配须拒绝。
    // 注：拒绝后 Hub 仍可正常把 pending 任务派给 ag2（合法派发），故只断言「未被申报翻成 running」。
    const ag1 = mkAgent(ctx.db, idA, projA.id);
    const ag2 = mkAgent(ctx.db, idA, projA.id);
    const proj = mkProject(ctx.db, idA, '/home/a/mismatch');
    const t = mkTask(ctx.db, idA, proj.id, 'pending-mismatch');
    assignTask(ctx.db, t.id, idA, ag1.agent.id);
    ctx.db.prepare("UPDATE tasks SET status = 'pending' WHERE id = ?").run(t.id);
    const { ws: ws2, frames } = await agentHelloCapture(ctx.port, ag2.token, { project_id: proj.id, running_tasks: [t.public_id] }, 600);
    expect(statusOf(ctx.db, t.id), 'non-dispatched agent claim must not flip task to running').not.toBe('running');
    const reject = frames.find((f) => f.type === 'reconcile_reject' && f.task_id === t.public_id);
    expect(reject, 'ownership_mismatch reject frame').toMatchObject({ reason: 'ownership_mismatch' });
    ws2.close();
  }, 15000);

  it('[SPEC] completed_pending 申报他人任务后 flush complete 须归属复查拒绝（cc §1.5「flush 归属复查」）', async () => {
    // 攻击面：awaitingTerminal（待终态确认）集合若不做归属校验，flushAllowed 会绕过 ownsTask。
    const victim = taskARunning('flush-victim'); // A 的用户任务，running，agent_id=agentA
    const ws = await connectAgent(ctx.port, tokenB);
    ws.on('error', () => undefined);
    ws.send(
      JSON.stringify({
        type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: projB.id,
        allowed_workdirs: [], max_concurrency: 1, running_tasks: [], completed_pending: [victim.public_id],
      }),
    );
    await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
    sendJson(ws, { type: 'complete', task_id: victim.public_id, session_id: 'evil', result: 'flush-pwned' });
    await sleep(500);
    expect(statusOf(ctx.db, victim.id), 'victim task must not be completed by foreign agent flush').toBe('running');
    const row = ctx.db.prepare('SELECT result_summary FROM tasks WHERE id = ?').get(victim.id) as { result_summary: string | null };
    expect(row.result_summary).not.toBe('flush-pwned');
    ws.close();
  }, 20000);
});

describe('C2 对账僵尸分支（client-connection §1.5 ②：Hub running×在线×未申报 → interrupted）', () => {
  it('[SPEC] agent 崩溃重启（重连后空申报）→ 其 running 任务置 interrupted 供重派', async () => {
    const { proj, ag } = freshA('zombie');
    const t = mkTask(ctx.db, idA, proj.id, 'zombie');
    assignTask(ctx.db, t.id, idA, ag.agent.id);
    // 第一次连接：started 使其 running（模拟崩溃前状态）
    const ws1 = await connectAgent(ctx.port, ag.token);
    ws1.send(JSON.stringify({ type: 'hello', protocol: 1, ...HELLO_BASE, project_id: proj.id }));
    await once(ws1, (m) => m.type === 'hello_ok', 'hello_ok');
    sendJson(ws1, { type: 'started', task_id: t.public_id, session_id: 'sid-z' });
    await sleep(250);
    expect(statusOf(ctx.db, t.id)).toBe('running');
    ws1.close();
    await sleep(150);
    // 第二次连接（崩溃重启）：空申报 → 文档僵尸分支要求 interrupted
    const ws2 = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    await sleep(500);
    expect(statusOf(ctx.db, t.id), 'zombie task should be interrupted').toBe('interrupted');
    ws2.close();
  }, 15000);
});

describe('C2b 对账僵尸分支×waiting_confirm（cc §1.5 ②）', () => {
  it('[SPEC] Hub waiting_confirm × Agent 在线 × 未申报 → interrupted（cc §1.5 ② 僵尸分支明文含 waiting_confirm）', async () => {
    const { proj, ag } = freshA('wc-zombie');
    const t = mkTask(ctx.db, idA, proj.id, 'wc-zombie');
    assignTask(ctx.db, t.id, idA, ag.agent.id);
    updateTaskStatus(ctx.db, t.id, idA, ['assigned'], 'running');
    updateTaskStatus(ctx.db, t.id, idA, ['running'], 'waiting_confirm');
    // 第一次连接后断开（模拟崩溃重启前状态）
    const ws1 = await connectAgent(ctx.port, ag.token);
    ws1.on('error', () => undefined);
    ws1.send(JSON.stringify({ type: 'hello', protocol: 1, ...HELLO_BASE, project_id: proj.id }));
    await once(ws1, (m) => m.type === 'hello_ok', 'hello_ok');
    ws1.close();
    await sleep(150);
    // 重连空申报 → cc §1.5 ②：running/waiting_confirm × 在线 × 未申报 → interrupted
    const ws2 = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    await sleep(500);
    // 注：review-findings-v2 closure#1 曾建议 waiting_confirm 未申报→保持等待，与 cc §1.5 现行文本冲突；
    // 以现行 cc §1.5 全分支判定表为准（reconcile.ts 纯函数亦含 waiting_confirm，网关接线不得收窄）。
    expect(statusOf(ctx.db, t.id), 'waiting_confirm zombie must be interrupted per cc §1.5').toBe('interrupted');
    ws2.close();
  }, 15000);
});

describe('C3 supersession 时机（cc §1.3 / arch H-3：hello 处理时关旧连接+先处理在途帧）', () => {
  it('[SPEC] 新连接仅完成升级（未发 hello）→ 旧连接不得被关闭；hello 后才 4410', async () => {
    const { proj, ag } = freshA('supersede1');
    const ws1 = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    const closeP = closedWith(ws1); // 先挂监听，防事件错过
    const ws2 = connectAgentRaw(ctx.port, ag.token); // 只升级，不发 hello
    ws2.on('error', () => undefined); //  teardown 竞态防护
    await opened(ws2);
    await sleep(400);
    expect(ws1.readyState, 'old conn must stay alive until new hello').toBe(WebSocket.OPEN);
    ws2.send(JSON.stringify({ type: 'hello', protocol: 1, ...HELLO_BASE, project_id: proj.id }));
    const outcome = await Promise.race([closeP.then((c) => `closed:${c}`), sleep(2500).then(() => 'never-closed')]);
    // 当前实现缺陷取证：升级 handler 已把 agentConns 覆盖为新连接 → hello 时 existing===conn → 永不 supersede，
    // 旧连接既不收 4410 也不停收帧（双活连接=双执行风险，arch H-3/security S-M4）。
    expect(outcome, 'old conn must be closed 4410 after new hello').toBe('closed:4410');
    ws2.close();
  }, 15000);

  it('conformance：4410 语义本身成立——第二连接 hello 后旧连接收 4410', async () => {
    const { proj, ag } = freshA('supersede2');
    const ws1 = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    const closeP = closedWith(ws1);
    const ws2 = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    const outcome = await Promise.race([closeP.then((c) => `closed:${c}`), sleep(2500).then(() => 'never-closed')]);
    expect(outcome, 'second hello must supersede old conn with 4410').toBe('closed:4410');
    ws2.close();
  }, 10000);
});

describe('C4 hello 入库（cc §1.3：agents.status/last_seen/allowed_workdirs/max_concurrency/location；PRD F2 单一事实源）', () => {
  it('[SPEC] hello 上报字段落 agents 表（hostname→location、version、workdirs、max_concurrency）', async () => {
    const { proj, ag } = freshA('hello');
    const ws = await agentHello(ctx.port, ag.token, {
      project_id: proj.id,
      hostname: 'hostX',
      version: '9.9.9',
      allowed_workdirs: ['/w1', '/w2'],
      max_concurrency: 3,
    });
    await sleep(300);
    const row = ctx.db.prepare('SELECT location, version, allowed_workdirs, max_concurrency, status FROM agents WHERE id = ?').get(ag.agent.id) as {
      location: string | null;
      version: string | null;
      allowed_workdirs: string;
      max_concurrency: number;
      status: string;
    };
    expect(row.status).toBe('online');
    expect(row.location, 'hostname→location (cc §1.3/L9)').toBe('hostX');
    expect(row.version).toBe('9.9.9');
    expect(JSON.parse(row.allowed_workdirs)).toEqual(['/w1', '/w2']);
    expect(row.max_concurrency).toBe(3);
    ws.close();
  });

  it('[SPEC] hello 上报 max_concurrency=3 → 3 个 pending 任务连派 3 单（PRD F2/§5 派发依据）', async () => {
    // 专用 project+agent，隔离其它用例的派发干扰
    const proj = mkProject(ctx.db, idA, '/home/a/conc');
    const ag = mkAgent(ctx.db, idA, proj.id);
    for (let i = 0; i < 3; i++) mkTask(ctx.db, idA, proj.id, `conc-${i}`);
    const { ws, frames } = await agentHelloCapture(ctx.port, ag.token, { project_id: proj.id, max_concurrency: 3 }, 900);
    const assigns = frames.filter((f) => f.type === 'assign');
    expect(assigns.length, 'three pending tasks with reported concurrency 3').toBe(3);
    ws.close();
  }, 15000);
});

describe('C5 answer 下行帧（cc §1.3 下行清单 / arch §3 waiting_confirm→running 触发）', () => {
  it('[SPEC] 用户答复 waiting_confirm 问题 → agent 收 answer 帧（否则 Agent 无从恢复执行）', async () => {
    const proj = mkProject(ctx.db, idA, '/home/a/answer');
    const ag = mkAgent(ctx.db, idA, proj.id);
    const t = mkTask(ctx.db, idA, proj.id, 'answer-loop');
    assignTask(ctx.db, t.id, idA, ag.agent.id);
    updateTaskStatus(ctx.db, t.id, idA, ['assigned'], 'running');
    const q = insertMessage(ctx.db, { task_id: t.id, author_type: 'agent', author_id: null, kind: 'question', content: '选哪个', options: ['A', 'B'], meta: null });
    updateTaskStatus(ctx.db, t.id, idA, ['running'], 'waiting_confirm');
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    const framesP = collect(ws, 1500); // 先挂收集器再触发答复（answer 帧竞态防护）
    const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/messages`, headers: authHeader(tokA), payload: { content: 'A' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().answered).toBe(true);
    const frames = await framesP;
    const answer = frames.find((f) => f.type === 'answer' && f.task_id === t.public_id);
    expect(answer, 'answer downlink frame must reach the agent').toBeTruthy();
    expect(answer?.message_id).toBe(q.id);
    ws.close();
  }, 15000);
});

describe('C6 终止态守卫×WS 迟到帧（cc §5 / task_list Phase1：迟到 complete/fail → reconcile_reject）', () => {
  it('conformance：done 后迟到 complete → reconcile_reject(terminal_state)，状态不变', async () => {
    const { proj, ag } = freshA('late-complete');
    const t = taskARunning('late-complete', ag.agent.id, proj.id);
    updateTaskStatus(ctx.db, t.id, idA, ['running'], 'done');
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'complete', task_id: t.public_id, session_id: 's', result: 'late' });
    const reject = await once(ws, (m) => m.type === 'reconcile_reject' && m.task_id === t.public_id, 'late complete reject');
    expect(reject.reason).toBe('terminal_state');
    expect(statusOf(ctx.db, t.id)).toBe('done');
    ws.close();
  });

  it('conformance：cancelled 后迟到 complete → reconcile_reject(terminal_state)', async () => {
    const { proj, ag } = freshA('late-complete-c');
    const t = taskARunning('late-complete-cancelled', ag.agent.id, proj.id);
    updateTaskStatus(ctx.db, t.id, idA, ['running'], 'cancelled');
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'complete', task_id: t.public_id, session_id: 's', result: 'late' });
    const reject = await once(ws, (m) => m.type === 'reconcile_reject' && m.task_id === t.public_id, 'late complete reject2');
    expect(reject.reason).toBe('terminal_state');
    expect(statusOf(ctx.db, t.id)).toBe('cancelled');
    ws.close();
  });

  it('[SPEC] cancelled 后迟到 fail → reconcile_reject(terminal_state)（文档要求 complete/fail 同待遇）', async () => {
    const { proj, ag } = freshA('late-fail');
    const t = taskARunning('late-fail', ag.agent.id, proj.id);
    updateTaskStatus(ctx.db, t.id, idA, ['running'], 'cancelled');
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'fail', task_id: t.public_id, reason: 'executor_error' });
    const reject = await once(ws, (m) => m.type === 'reconcile_reject' && m.task_id === t.public_id, 'late fail reject', 2500);
    expect(reject.reason).toBe('terminal_state');
    expect(statusOf(ctx.db, t.id)).toBe('cancelled');
    ws.close();
  }, 10000);

  it('[SPEC] 已终止任务迟到 fail 不得向用户推送虚假 task.status=failed', async () => {
    const { proj, ag } = freshA('late-fail-push');
    const t = taskARunning('late-fail-push', ag.agent.id, proj.id);
    updateTaskStatus(ctx.db, t.id, idA, ['running'], 'done');
    const ticket = await getTicket(ctx.app, tokA);
    const userWs = await connectUser(ctx.port, ticket);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'fail', task_id: t.public_id, reason: 'executor_error' });
    const pushes = await collect(userWs, 700);
    const falseFailed = pushes.find((p) => p.type === 'task.status' && p.status === 'failed');
    expect(falseFailed, 'no false failed push for done task').toBeUndefined();
    ws.close();
    userWs.close();
  }, 15000);
});

describe('C7 取消传播（PRD F3：cancel 帧下行；conformance）', () => {
  it('running 任务被用户取消 → agent 收 cancel 帧；任务置 cancelled', async () => {
    // 专用 project+agent：任务经 hello 后正常派发（不预 assign，避免派发竞态）
    const proj = mkProject(ctx.db, idA, '/home/a/cancel');
    const ag = mkAgent(ctx.db, idA, proj.id);
    const t = mkTask(ctx.db, idA, proj.id, 'cancel-prop');
    const { ws, frames } = await agentHelloCapture(ctx.port, ag.token, { project_id: proj.id }, 900);
    const assign = frames.find((f) => f.type === 'assign' && f.task_id === t.public_id);
    expect(assign, 'assign frame for dispatched task').toBeTruthy();
    // assign 帧不得携带 permission_mode（v2.2 定案）
    expect(assign).not.toHaveProperty('permission_mode');
    sendJson(ws, { type: 'started', task_id: t.public_id, session_id: 'sid-c' });
    await sleep(200);
    const cancelP = once(ws, (m) => m.type === 'cancel' && m.task_id === t.public_id, 'cancel frame'); // 先挂监听再取消
    const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/cancel`, headers: authHeader(tokA) });
    expect(r.statusCode).toBe(200);
    expect(r.json().wasRunning).toBe(true);
    const cancel = await cancelP;
    expect(cancel.type).toBe('cancel');
    expect(statusOf(ctx.db, t.id)).toBe('cancelled');
    ws.close();
  }, 15000);
});

describe('C8 握手认证关闭码（cc §6 语义表）', () => {
  it('缺失 token → 4401；未知 token → 4403；协议版本不符 → 4409', async () => {
    const noTok = connectAgentRaw(ctx.port, null);
    expect(await closedWith(noTok)).toBe(4401);
    const badTok = connectAgentRaw(ctx.port, 'tr_wrongwrongwrong11');
    expect(await closedWith(badTok)).toBe(4403);
    const { proj, ag } = freshA('codes');
    const ws = await connectAgent(ctx.port, ag.token);
    const closeP = closedWith(ws);
    sendJson(ws, { type: 'hello', protocol: 99, ...HELLO_BASE, project_id: proj.id });
    expect(await closeP).toBe(4409);
  }, 15000);
});