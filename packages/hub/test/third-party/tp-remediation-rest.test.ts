/**
 * 第三方验收 K：B 系列整改复核（REST 面）——commit 7d0e839。
 * 覆盖：B1 reset-key 轮换（旧 key 立即失效/新 key 一次性/审计/跨用户 404）；
 * B3 cron 最小间隔 5min（arch §6/PRD F7）+ 每用户调度上限 20 + 活跃任务上限 200。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './helpers.js';
import {
  agentHello,
  authHeader,
  closedWith,
  collect,
  connectAgentRaw,
  connectUser,
  getTicket,
  loginToken,
  mkAgent,
  mkProject,
  mkTask,
  mkUser,
  multipartBody,
  opened,
  startCtx,
  stopCtx,
} from './helpers.js';
import { assignTask, createTask } from '../../src/db/index.js';

let ctx: Ctx;
let id: number;
let tok: string;

beforeAll(async () => {
  ctx = await startCtx('remediation');
  id = mkUser(ctx.db, 'rem-a@tp.test').id;
  tok = await loginToken(ctx.app, 'rem-a@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

const H = () => authHeader(tok);

describe('K1 B1：agents reset-key 轮换（PRD F2「轮换走 reset（旧 Key 立即失效）」/ cc §1.1 / arch §4.1）', () => {
  it('旧 key 立即失效（WS 4403 + 上传 401）；新 key 一次性展示可用；审计 agent_reset_key；跨用户 404', async () => {
    const { app, db } = ctx;
    const proj = mkProject(db, id, '/home/rem/k1');
    const created = await app.inject({ method: 'POST', url: '/api/agents', headers: H(), payload: { name: 'rk', project_id: proj.id } });
    expect(created.statusCode).toBe(201);
    const agentId = created.json().agent.id as number;
    const oldToken = created.json().token as string;

    // 旧 key 活跃连接可用
    const wsOld = await agentHello(ctx.port, oldToken, { project_id: proj.id });
    wsOld.close();

    // reset：201 + 一次性新 token
    const rk = await app.inject({ method: 'POST', url: `/api/agents/${agentId}/reset-key`, headers: H() });
    expect(rk.statusCode).toBe(201);
    const newToken = rk.json().token as string;
    expect(newToken).toMatch(/^tr_/);
    expect(newToken).not.toBe(oldToken);
    // 掩码已轮换
    const mask = (db.prepare('SELECT key_mask FROM agents WHERE id = ?').get(agentId) as { key_mask: string }).key_mask;
    expect(mask).toContain('••••');

    // 旧 key：WS 握手 4403（已吊销/无权）
    const wsBad = connectAgentRaw(ctx.port, oldToken);
    wsBad.on('error', () => undefined);
    expect(await closedWith(wsBad)).toBe(4403);
    // 旧 key：REST 上传 401
    const { multipartBody } = await import('./helpers.js');
    const { body, boundary } = multipartBody({ task_id: 'T-1', kind: 'other' }, { filename: 'x.bin', content: Buffer.from('z') });
    const up = await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-agent-key': `Bearer ${oldToken}` },
      payload: body,
    });
    expect(up.statusCode).toBe(401);

    // 新 key：可用
    const wsNew = await agentHello(ctx.port, newToken, { project_id: proj.id });
    wsNew.close();

    // 审计 agent_reset_key
    const audit = db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='agent_reset_key' AND actor_id = ? AND target = ?")
      .get(id, String(agentId)) as { n: number };
    expect(audit.n).toBe(1);

    // 跨用户 reset → 404
    const idB = mkUser(db, 'rem-b@tp.test').id;
    const tokB = await loginToken(app, 'rem-b@tp.test');
    expect((await app.inject({ method: 'POST', url: `/api/agents/${agentId}/reset-key`, headers: authHeader(tokB) })).statusCode).toBe(404);
    void idB;
  }, 20000);
});

describe('K2 B3：cron 最小间隔 5min（arch §6 / PRD F7）', () => {
  it("'* * * * *' 与 '*/1'/'*/4' 拒绝 400 cron_min_interval；'*/5'/单刻/合法间隔接受", async () => {
    const { app, db } = ctx;
    const id2 = mkUser(db, 'rem-cron@tp.test').id;
    const tok2 = await loginToken(app, 'rem-cron@tp.test');
    const proj = mkProject(db, id2, '/home/rem/cron');
    const H2 = () => authHeader(tok2);
    const post = (cron: string) =>
      app.inject({ method: 'POST', url: '/api/schedules', headers: H2(), payload: { name: `c-${cron}`, cron, timezone: 'UTC', prompt_template: 'p', project_id: proj.id } });

    expect((await post('* * * * *')).statusCode).toBe(400);
    expect((await post('* * * * *')).json().error).toBe('cron_min_interval');
    expect((await post('*/1 * * * *')).statusCode).toBe(400);
    expect((await post('*/4 * * * *')).statusCode).toBe(400);
    expect((await post('0-3 * * * *')).statusCode).toBe(400); // 展开 0,1,2,3 环周期间隔 <5
    expect((await post('*/5 * * * *')).statusCode).toBe(201);
    expect((await post('0 9 * * *')).statusCode).toBe(201);
    expect((await post('7,17,27,37,47,57 * * * *')).statusCode).toBe(201); // 间隔 10
    expect((await post('55,5 * * * *')).statusCode).toBe(201); // 环周回绕 55→5(次日)=10min

    // PUT 同样守卫
    const sched = (await post('0 9 * * *')).json().schedule;
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${sched.id}`, headers: H2(), payload: { cron: '*/2 * * * *' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${sched.id}`, headers: H2(), payload: { cron: '0 */6 * * *' } })).statusCode).toBe(200);
  });
});

describe('K3 B3：每用户调度上限 20 / 活跃任务上限 200', () => {
  it('第 21 个调度计划 → 429 schedule_cap', async () => {
    const { app, db } = ctx;
    const id3 = mkUser(db, 'rem-cap@tp.test').id;
    const tok3 = await loginToken(app, 'rem-cap@tp.test');
    const proj = mkProject(db, id3, '/home/rem/cap');
    const H3 = () => authHeader(tok3);
    for (let i = 0; i < 20; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/schedules', headers: H3(), payload: { name: `s${i}`, cron: '0 9 * * *', timezone: 'UTC', prompt_template: 'p', project_id: proj.id } });
      expect(r.statusCode, `schedule ${i}`).toBe(201);
    }
    const r21 = await app.inject({ method: 'POST', url: '/api/schedules', headers: H3(), payload: { name: 's20', cron: '0 9 * * *', timezone: 'UTC', prompt_template: 'p', project_id: proj.id } });
    expect(r21.statusCode).toBe(429);
    expect(r21.json().error).toBe('schedule_cap');
  }, 30000);

  it('活跃任务 200 上限：第 201 个 → 429 active_task_cap；终态任务不占额', async () => {
    const { app, db } = ctx;
    const id4 = mkUser(db, 'rem-cap2@tp.test').id;
    const tok4 = await loginToken(app, 'rem-cap2@tp.test');
    const proj = mkProject(db, id4, '/home/rem/cap2');
    const mk = () =>
      createTask(db, { user_id: id4, project_id: proj.id, title: 'seed', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    // 198 活跃 + 2 终态（done）→ REST 创建应成功（活跃 199 < 200）
    for (let i = 0; i < 198; i++) mk();
    for (let i = 0; i < 2; i++) {
      const t = mk();
      db.prepare("UPDATE tasks SET status='done', finished_at=datetime('now') WHERE id = ?").run(t.id);
    }
    const ok = await app.inject({ method: 'POST', url: '/api/tasks', headers: authHeader(tok4), payload: { project_id: proj.id, title: 'within-cap' } });
    expect(ok.statusCode).toBe(201); // 活跃 = 199
    // 再补 1 个活跃 → 活跃 = 200 → 下一个 429
    mk();
    const over = await app.inject({ method: 'POST', url: '/api/tasks', headers: authHeader(tok4), payload: { project_id: proj.id, title: 'over-cap' } });
    expect(over.statusCode).toBe(429);
    expect(over.json().error).toBe('active_task_cap');
  }, 60000);
});

describe('K4 B2：用户推送事件补齐（task.created / task.artifact；arch §4.3 七事件）', () => {
  it('REST 建任务 → task.created 推送；agent 上传产物 → task.artifact 推送', async () => {
    const { app, db } = ctx;
    const id5 = mkUser(db, 'rem-push@tp.test').id;
    const tok5 = await loginToken(app, 'rem-push@tp.test');
    const proj = mkProject(db, id5, '/home/rem/push');
    const ticket = await getTicket(app, tok5);
    const userWs = await connectUser(ctx.port, ticket);
    const pushesP = collect(userWs, 1500);

    // REST 建任务 → task.created
    const created = await app.inject({ method: 'POST', url: '/api/tasks', headers: authHeader(tok5), payload: { project_id: proj.id, title: 'push-me' } });
    expect(created.statusCode).toBe(201);
    const pub = created.json().task.public_id as string;

    // agent 上传（任务指派给该 agent）→ task.artifact
    const ag = mkAgent(db, id5, proj.id);
    assignTask(db, created.json().task.id as number, id5, ag.agent.id);
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('push')]);
    const { body, boundary } = multipartBody({ task_id: pub, kind: 'screenshot' }, { filename: 'p.png', content: PNG, contentType: 'image/png' });
    const up = await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-agent-key': `Bearer ${ag.token}` },
      payload: body,
    });
    expect(up.statusCode).toBe(201);

    const pushes = await pushesP;
    const tc = pushes.find((p) => p.type === 'task.created' && (p.task as { public_id?: string })?.public_id === pub);
    expect(tc, 'task.created push').toBeTruthy();
    const ta = pushes.find((p) => p.type === 'task.artifact' && p.task_id === pub);
    expect(ta, 'task.artifact push').toBeTruthy();
    expect((ta?.artifact as { filename?: string })?.filename).toBe('p.png');
    userWs.close();
  }, 15000);
});