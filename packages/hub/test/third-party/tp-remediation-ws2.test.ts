/**
 * 第三方验收 M：B 系列整改复核（supersession drain / wechat 契约 / N5 审计快照 / N6 done_count）——commit 7d0e839。
 * B7：cc §1.3「先处理旧连接已收帧，再关旧连接(4410)」+ 7d0e839 修正（supersede 时即调度 drain，无后续消息也关闭）。
 * B8：PRD F1/cc §3 wechat 桩契约（code2session 形状/bind_ticket 5min 单次/bind 须 JWT/openid 永不客户端传入）。
 * N5：arch §3 tasks.permission_mode=assign 时审计快照（started 帧上报）。
 * N6：PRD F2 done_count（完成数语义）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Ctx } from './helpers.js';
import {
  agentHello,
  authHeader,
  closedWith,
  loginToken,
  mkAgent,
  mkProject,
  mkTask,
  mkUser,
  once,
  sendJson,
  sleep,
  startCtx,
  stopCtx,
} from './helpers.js';
import { assignTask } from '../../src/db/index.js';

let ctx: Ctx;
let id: number;
let tok: string;
let fake: Server | null = null;

beforeAll(async () => {
  ctx = await startCtx('remediation-ws2');
  id = mkUser(ctx.db, 'remws2-a@tp.test').id;
  tok = await loginToken(ctx.app, 'remws2-a@tp.test');
});

afterAll(async () => {
  delete process.env.WECHAT_CODE2SESSION_URL;
  if (fake) await new Promise((r) => fake?.close(() => r()));
  await stopCtx(ctx);
});

const H = () => authHeader(tok);

describe('M1 B7：supersession drain（cc §1.3 / task_list Phase1「先处理旧连接在途帧再关+4410」）', () => {
  it('conformance：supersede 后旧连接无任何后续消息也必须收 4410 关闭（7d0e839 修正点）', async () => {
    const { db } = ctx;
    const proj = mkProject(db, id, '/home/remws2/drain1');
    const ag = mkAgent(db, id, proj.id);
    const ws1 = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    const closeP = closedWith(ws1);
    const ws2 = await agentHello(ctx.port, ag.token, { project_id: proj.id }); // 旧连接全程静默
    expect(await Promise.race([closeP, sleep(2000).then(() => -1)]), 'silent old conn must close 4410').toBe(4410);
    ws2.close();
  }, 15000);

  it('conformance：跨 supersession 不丢帧——旧连接在途 started 生效（或经新连接申报恢复），新连接接管派发', async () => {
    const { db } = ctx;
    const proj = mkProject(db, id, '/home/remws2/drain2');
    const ag = mkAgent(db, id, proj.id);
    const t = mkTask(db, id, proj.id, 'drain-task');
    assignTask(db, t.id, id, ag.agent.id);
    const ws1 = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    const closeP = closedWith(ws1);
    // 旧连接在途帧：started（发送先于新连接 hello）
    sendJson(ws1, { type: 'started', task_id: t.public_id, session_id: 'sid-drain' });
    await sleep(150);
    expect((await ctx.db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as { status: string }).status).toBe('running');
    // 新连接（agent 重启语义）：申报在跑任务 → 接管
    const ws2 = await agentHello(ctx.port, ag.token, { project_id: proj.id, running_tasks: [t.public_id] });
    expect(await Promise.race([closeP, sleep(2000).then(() => -1)]), 'old conn closed after drain').toBe(4410);
    await sleep(300);
    expect((await ctx.db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as { status: string }).status).toBe('running');
    ws2.close();
  }, 15000);
});

describe('M2 B8：wechat 桩契约（PRD F1 / cc §3）', () => {
  it('未配置 code2session 端点 → 501（先于 env 注入执行）', async () => {
    expect(process.env.WECHAT_CODE2SESSION_URL).toBeUndefined();
    const r = await ctx.app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'x' } });
    expect(r.statusCode).toBe(501);
  });

  it('code2session 失败 → 502；未绑定 → 409 need_bind+bind_ticket；bind 须 JWT+单次-use；绑定后发 JWT；openid 客户端传入 → 400', async () => {
    const { app, db } = ctx;
    // 假 code2session 服务
    fake = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { code?: string };
        res.setHeader('content-type', 'application/json');
        if (parsed.code === 'good-code') res.end(JSON.stringify({ openid: 'ox_tp_1' }));
        else res.end(JSON.stringify({ errcode: 40029, errmsg: 'invalid code' }));
      });
    });
    await new Promise((r) => fake?.listen(0, '127.0.0.1', r));
    const port = (fake.address() as AddressInfo).port;
    process.env.WECHAT_CODE2SESSION_URL = `http://127.0.0.1:${port}/session`;

    // 无效 code → 502
    const bad = await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'bad-code' } });
    expect(bad.statusCode).toBe(502);
    expect(bad.json().error).toBe('code2session_failed');

    // 未绑定 openid → 409 need_bind + bind_ticket（wxb_ 前缀）
    const nb = await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'good-code' } });
    expect(nb.statusCode).toBe(409);
    expect(nb.json().need_bind).toBe(true);
    const bindTicket = nb.json().bind_ticket as string;
    expect(bindTicket.startsWith('wxb_')).toBe(true);

    // bind 未认证 → 401
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat/bind', payload: { bind_ticket: bindTicket } })).statusCode).toBe(401);

    // openid 客户端传入 → 400（strict；openid 永不接受客户端传入）
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'good-code', openid: 'ox_spoof' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat/bind', headers: H(), payload: { bind_ticket: bindTicket, openid: 'ox_spoof' } })).statusCode).toBe(400);

    // bind 携带有效 JWT → 201 + 绑定落库 + 审计 wechat_bind
    const ok = await app.inject({ method: 'POST', url: '/api/auth/wechat/bind', headers: H(), payload: { bind_ticket: bindTicket } });
    expect(ok.statusCode).toBe(201);
    const binding = db.prepare("SELECT user_id, openid FROM wechat_bindings WHERE openid='ox_tp_1'").get() as { user_id: number; openid: string } | undefined;
    expect(binding).toMatchObject({ user_id: id, openid: 'ox_tp_1' });
    const audit = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='wechat_bind' AND actor_id = ?").get(id) as { n: number };
    expect(audit.n).toBe(1);

    // bind_ticket 单次-use：重放 → 401
    const replay = await app.inject({ method: 'POST', url: '/api/auth/wechat/bind', headers: H(), payload: { bind_ticket: bindTicket } });
    expect(replay.statusCode).toBe(401);

    // 已绑定 openid → 直接发 JWT（active 用户）
    const bound = await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'good-code' } });
    expect(bound.statusCode).toBe(200);
    expect(typeof bound.json().token).toBe('string');
    expect(bound.json().user.id).toBe(id);

    // 禁用用户 → 403 account_disabled
    db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(id);
    const dis = await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'good-code' } });
    expect(dis.statusCode).toBe(403);
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(id);
  }, 20000);
});

describe('M3 N5：started.permission_mode 审计快照（arch §3/§5：tasks.permission_mode=assign 时快照）', () => {
  it('started 携带合法 permission_mode → 落 tasks 快照；缺省 → NULL；非法枚举 → 帧丢弃不崩溃', async () => {
    const { db } = ctx;
    const proj = mkProject(db, id, '/home/remws2/pm');
    const ag = mkAgent(db, id, proj.id);
    const t1 = mkTask(db, id, proj.id, 'pm-1');
    const t2 = mkTask(db, id, proj.id, 'pm-2');
    assignTask(db, t1.id, id, ag.agent.id);
    assignTask(db, t2.id, id, ag.agent.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'started', task_id: t1.public_id, session_id: 's1', permission_mode: 'dontAsk' });
    await sleep(250);
    sendJson(ws, { type: 'started', task_id: t2.public_id, session_id: 's2' });
    await sleep(250);
    const pm1 = (db.prepare('SELECT permission_mode FROM tasks WHERE id = ?').get(t1.id) as { permission_mode: string | null }).permission_mode;
    const pm2 = (db.prepare('SELECT permission_mode FROM tasks WHERE id = ?').get(t2.id) as { permission_mode: string | null }).permission_mode;
    expect(pm1).toBe('dontAsk'); // 审计快照落库
    expect(pm2).toBeNull(); // 缺省不写
    // 非法枚举帧被 strict schema 丢弃：连接存活 + 状态不受影响
    const t3 = mkTask(db, id, proj.id, 'pm-3');
    assignTask(db, t3.id, id, ag.agent.id);
    ws.send(JSON.stringify({ type: 'started', task_id: t3.public_id, session_id: 's3', permission_mode: 'bogus' }));
    sendJson(ws, { type: 'ping' });
    const pong = await once(ws, (m) => m.type === 'pong', 'pong after invalid frame', 2500);
    expect(pong.type).toBe('pong');
    const st3 = (db.prepare('SELECT status FROM tasks WHERE id = ?').get(t3.id) as { status: string }).status;
    expect(st3).toBe('assigned'); // 非法帧未生效
    ws.close();
  }, 15000);
});

describe('M4 N6：done_count 完成数语义（PRD F2）', () => {
  it('[SPEC] 完整生命周期 started→complete 后 done_count 恰为 1（不得在 started 预计）', async () => {
    const { db } = ctx;
    const proj = mkProject(db, id, '/home/remws2/dc');
    const ag = mkAgent(db, id, proj.id);
    const t = mkTask(db, id, proj.id, 'dc-1');
    assignTask(db, t.id, id, ag.agent.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'started', task_id: t.public_id, session_id: 'sdc' });
    await sleep(200);
    sendJson(ws, { type: 'complete', task_id: t.public_id, session_id: 'sdc', result: 'ok' });
    await sleep(300);
    expect((await db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as { status: string }).status).toBe('done');
    const dc = (db.prepare('SELECT done_count FROM agents WHERE id = ?').get(ag.agent.id) as { done_count: number }).done_count;
    // PRD F2 done_count=完成数：started 不是完成；complete/fail 各计一次 → 恰 1
    expect(dc, 'done_count must equal completed tasks (started must not pre-count)').toBe(1);
    ws.close();
  }, 15000);

  it('[SPEC] started 后被取消的任务不计入 done_count', async () => {
    const { db, app } = ctx;
    const proj = mkProject(db, id, '/home/remws2/dc2');
    const ag = mkAgent(db, id, proj.id);
    const t = mkTask(db, id, proj.id, 'dc-2');
    assignTask(db, t.id, id, ag.agent.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    sendJson(ws, { type: 'started', task_id: t.public_id, session_id: 'sdc2' });
    await sleep(200);
    const c = await app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/cancel`, headers: H() });
    expect(c.statusCode).toBe(200);
    await sleep(300);
    const dc = (db.prepare('SELECT done_count FROM agents WHERE id = ?').get(ag.agent.id) as { done_count: number }).done_count;
    expect(dc, 'cancelled task is not a completion').toBe(0);
    ws.close();
  }, 15000);
});