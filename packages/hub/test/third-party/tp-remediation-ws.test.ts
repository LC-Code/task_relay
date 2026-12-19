/**
 * 第三方验收 L：B 系列整改复核（WS/资源面）——commit 7d0e839。
 * 覆盖：B4 每任务事件上限 10k+gap / pruneTaskEvents 7 天保留；
 * B5 每连接消息限速 120 帧/60s→4429 + 用户 WS 握手桶 10/60s→4429；
 * B6 删除 Agent 即时关连 4403 + 活连接 60s token_hash 重查吊销（cc §1.1）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WSClient } from 'ws';
import type { Ctx } from './helpers.js';
import {
  agentHello,
  authHeader,
  closedWith,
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
  stopCtx,
} from './helpers.js';
import { assignTask, pruneTaskEvents } from '../../src/db/index.js';

let ctx: Ctx;
let id: number;
let tok: string;

beforeAll(async () => {
  ctx = await startCtx('remediation-ws');
  id = mkUser(ctx.db, 'remws-a@tp.test').id;
  tok = await loginToken(ctx.app, 'remws-a@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

describe('L1 B4：每任务事件上限 10k + gap 事件；prune 保留策略', () => {
  it('事件达 10k 上限后 event_batch 拒收并记 gap{dropped:event_cap}（单事务批量写路径）', async () => {
    const { db } = ctx;
    const proj = mkProject(db, id, '/home/remws/cap');
    const ag = mkAgent(db, id, proj.id);
    const t = mkTask(db, id, proj.id, 'ev-cap');
    assignTask(db, t.id, id, ag.agent.id);
    // 直接铺 10,000 条事件（seq 0..9999）——注意 db.transaction(fn) 返回包装函数，须调用
    db.transaction(() => {
      const ins = db.prepare('INSERT INTO task_events (task_id, seq, type, payload) VALUES (?, ?, ?, ?)');
      for (let s = 0; s < 10_000; s++) ins.run(t.id, s, 'text', JSON.stringify({ s }));
    })();
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    // O1 验证（a74d06f）：超限被丢弃的事件不得推送 task.event（push 仅含事务内实际落库事件）
    const userWs = await connectUser(ctx.port, await getTicket(ctx.app, tok));
    const userPushesP = collect(userWs, 900);
    sendJson(ws, { type: 'event_batch', task_id: t.public_id, events: [{ seq: 10_000, type: 'text', payload: { x: 1 } }, { seq: 10_001, type: 'text', payload: { x: 2 } }] });
    await sleep(400);
    const rows = db.prepare('SELECT seq, type FROM task_events WHERE task_id = ? AND seq >= 10_000 ORDER BY seq').all(t.id) as Array<{ seq: number; type: string }>;
    expect(rows, 'no text events beyond cap; single gap marker').toEqual([{ seq: 10_000, type: 'gap' }]);
    const total = (db.prepare('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?').get(t.id) as { n: number }).n;
    expect(total).toBe(10_001);
    const pushes = await userPushesP;
    expect(pushes.filter((p) => p.type === 'task.event'), 'O1: dropped events must not be pushed').toHaveLength(0);
    userWs.close();
    ws.close();
  }, 30000);

  it('pruneTaskEvents：终态且 finished_at 早于 cutoff（7 天）的事件清除；近期终态与非终态保留', () => {
    const { db } = ctx;
    const proj = mkProject(db, id, '/home/remws/prune');
    const mk = (title: string) => mkTask(db, id, proj.id, title);
    const old = mk('prune-old');
    const recent = mk('prune-recent');
    const live = mk('prune-live');
    for (const t of [old, recent, live]) {
      db.prepare('INSERT INTO task_events (task_id, seq, type, payload) VALUES (?, 0, ?, ?)').run(t.id, 'text', '{}');
    }
    db.prepare("UPDATE tasks SET status='done', finished_at=? WHERE id=?").run(new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString(), old.id);
    db.prepare("UPDATE tasks SET status='failed', finished_at=? WHERE id=?").run(new Date(Date.now() - 3600 * 1000).toISOString(), recent.id);
    db.prepare("UPDATE tasks SET status='running', started_at=? WHERE id=?").run(new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString(), live.id);
    const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const n = pruneTaskEvents(db, cutoff);
    expect(n).toBe(1);
    const count = (taskId: number) => (db.prepare('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?').get(taskId) as { n: number }).n;
    expect(count(old.id)).toBe(0); // 终态+超期 → 清除
    expect(count(recent.id)).toBe(1); // 终态+未超期 → 保留
    expect(count(live.id)).toBe(1); // 非终态 → 保留（即使 started_at 很旧）
  });
});

describe('L2 B5：每连接消息限速 + 用户 WS 握手桶', () => {
  it('agent 连接 60s 内第 121 帧 → 4429 关闭', async () => {
    const { db } = ctx;
    const proj = mkProject(db, id, '/home/remws/ml');
    const ag = mkAgent(db, id, proj.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id }); // hello = 第 1 帧
    const closeP = closedWith(ws);
    for (let i = 0; i < 130; i++) {
      if (ws.readyState !== 1) break;
      sendJson(ws, { type: 'ping' });
    }
    expect(await Promise.race([closeP, sleep(3000).then(() => -1)]), 'message rate limit 4429').toBe(4429);
  }, 15000);

  it('用户 WS 握手桶：同 user 60s 内第 11 次握手 → 4429', async () => {
    const { app } = ctx;
    const socks: WSClient[] = [];
    for (let i = 0; i < 10; i++) {
      const ticket = await getTicket(app, tok);
      const ws = await connectUser(ctx.port, ticket);
      socks.push(ws);
    }
    const ticket11 = await getTicket(app, tok);
    const ws11 = await connectUser(ctx.port, ticket11); // 升级完成后服务端即关（open 先于 close，顺序有保证）
    expect(await closedWith(ws11)).toBe(4429);
    for (const s of socks) s.close();
  }, 20000);
});

describe('L3 B6：吊销时效（cc §1.1「吊销=删哈希；活连接 60s 周期重查」）', () => {
  it('DELETE agent → 活连接即时关闭 4403', async () => {
    const { db, app } = ctx;
    const proj = mkProject(db, id, '/home/remws/del');
    const ag = mkAgent(db, id, proj.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    const closeP = closedWith(ws);
    const del = await app.inject({ method: 'DELETE', url: `/api/agents/${ag.agent.id}`, headers: authHeader(tok) });
    expect(del.statusCode).toBe(204);
    expect(await Promise.race([closeP, sleep(3000).then(() => -1)]), 'immediate close on delete').toBe(4403);
  }, 15000);

  it('token_hash 被轮换（reset-key 同效路径）→ 活连接 ≤60s 重查关闭 4403', async () => {
    const { db } = ctx;
    const proj = mkProject(db, id, '/home/remws/recheck');
    const ag = mkAgent(db, id, proj.id);
    const ws = await agentHello(ctx.port, ag.token, { project_id: proj.id });
    const closeP = closedWith(ws);
    // 模拟吊销：DB 直接轮换哈希（reset-key 的数据层等价）
    db.prepare('UPDATE agents SET token_hash = ? WHERE id = ?').run('f'.repeat(64), ag.agent.id);
    const outcome = await Promise.race([closeP.then((c) => c), sleep(70_000).then(() => -1)]);
    expect(outcome, 'live conn revoked within 60s recheck').toBe(4403);
  }, 90_000);
});