/**
 * 第三方验收 G：ticket 原子性/限速桶/用户 WS 生命周期（architecture §6：ticket 原子单次+timingSafeEqual+30s、
 * 握手限速每 agent_id/user 桶、WS 最大寿命、Origin 白名单、token_version 吊销主动关闭；
 * client-connection §2；security M2/M3/M4/S-M4）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { WSClient } from 'ws';
import type { Ctx } from './helpers.js';
import {
  authHeader,
  closedWith,
  connectAgentRaw,
  connectUser,
  getTicket,
  loginToken,
  mkAgent,
  mkProject,
  mkUser,
  opened,
  sleep,
  startCtx,
  stopCtx,
} from './helpers.js';
import { TicketStore } from '../../src/ws/tickets.js';

let ctx: Ctx;
let id: number;
let tok: string;

beforeAll(async () => {
  ctx = await startCtx('tick');
  id = mkUser(ctx.db, 'tick-a@tp.test').id;
  tok = await loginToken(ctx.app, 'tick-a@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

/**
 * 等待 socket 最终结局：'open'（open 后 settleMs 内未被关闭）或关闭码。
 * 注意：败者 socket 也会先触发 'open'（升级成功后服务端才发 close 帧），
 * 故 open 需延迟确认，close 先到则以 close 为准。
 */
function raceOutcome(ws: WSClient, settleMs = 300): Promise<'open' | number> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: 'open' | number): void => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    ws.once('open', () => setTimeout(() => done('open'), settleMs));
    ws.once('close', (code: number) => done(code));
    ws.once('error', () => done(-1));
  });
}

describe('G1 ticket 原子单次（security M2）', () => {
  it('并发 consume（Promise.all 多路）仅一次成功', async () => {
    const store = new TicketStore();
    const t = store.issue(42);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => Promise.resolve().then(() => store.consume(t))),
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(results.find((r) => r !== null)).toEqual({ userId: 42 });
  });

  it('E2E：同一 ticket 双连接竞态 → 恰一个建立，另一个 4401', async () => {
    const ticket = await getTicket(ctx.app, tok);
    const url = `ws://127.0.0.1:${ctx.port}/api/ws?ticket=${ticket}`;
    const s1 = new WebSocket(url);
    const s2 = new WebSocket(url);
    const [o1, o2] = await Promise.all([raceOutcome(s1), raceOutcome(s2)]);
    const outs = [o1, o2];
    expect(outs.filter((o) => o === 'open')).toHaveLength(1);
    expect(outs.filter((o) => o === 4401)).toHaveLength(1);
    for (const s of [s1, s2]) if (s.readyState === WebSocket.OPEN) s.close();
  }, 10000);

  it('ticket 端点未认证 → 401；ticket TTL 过期拒绝', async () => {
    expect((await ctx.app.inject({ method: 'POST', url: '/api/ws/ticket' })).statusCode).toBe(401);
    const store = new TicketStore();
    const t = store.issue(1, 1); // 1s TTL
    expect(store.consume(t, Date.now() + 2000)).toBeNull();
  });
});

describe('G2 限速（architecture §6：auth 5/分、WS 握手每 agent 桶）', () => {
  it('注册 5/分：第 6 次 → 429', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await ctx.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: `rl${i}@tp.test`, password: 'longenough1', name: 'n' } });
      expect(r.statusCode, `register ${i}`).toBe(201);
    }
    const sixth = await ctx.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'rl5@tp.test', password: 'longenough1', name: 'n' } });
    expect(sixth.statusCode).toBe(429);
  });

  it('WS 握手限速桶：同 agent 第 11 次握手 → 4429', async () => {
    const proj = mkProject(ctx.db, id, '/home/tick/rl');
    const ag = mkAgent(ctx.db, id, proj.id);
    const socks: WSClient[] = [];
    for (let i = 0; i < 10; i++) {
      const ws = connectAgentRaw(ctx.port, ag.token);
      ws.on('error', () => undefined); // teardown 竞态防护
      await opened(ws);
      socks.push(ws);
    }
    const elevens = connectAgentRaw(ctx.port, ag.token);
    elevens.on('error', () => undefined);
    expect(await closedWith(elevens)).toBe(4429);
    for (const s of socks) s.close();
  }, 20000);
});

describe('G3 用户 WS 生命周期（PRD F1/token_version 吊销；cc §2）', () => {
  it('改密 → 既有用户 WS 连接被 4401 主动关闭', async () => {
    const u = mkUser(ctx.db, 'rev1@tp.test');
    const t = await loginToken(ctx.app, 'rev1@tp.test');
    const ticket = await getTicket(ctx.app, t);
    const ws = await connectUser(ctx.port, ticket);
    const closeP = closedWith(ws);
    const r = await ctx.app.inject({ method: 'POST', url: '/api/auth/password', headers: authHeader(t), payload: { old_password: 'longenough1', new_password: 'newpass-long1' } });
    expect(r.statusCode).toBe(204);
    expect(await closeP).toBe(4401);
    void u;
  });

  it('管理员禁用 → 既有用户 WS 连接被 4401 关闭', async () => {
    const admin = mkUser(ctx.db, 'rev-admin@tp.test', 'admin');
    const adminTok = await loginToken(ctx.app, 'rev-admin@tp.test');
    const u = mkUser(ctx.db, 'rev2@tp.test');
    const t = await loginToken(ctx.app, 'rev2@tp.test');
    const ticket = await getTicket(ctx.app, t);
    const ws = await connectUser(ctx.port, ticket);
    const closeP = closedWith(ws);
    const r = await ctx.app.inject({ method: 'POST', url: `/api/users/${u.id}/approve`, headers: authHeader(adminTok), payload: { status: 'disabled' } });
    expect(r.statusCode).toBe(200);
    expect(await closeP).toBe(4401);
    void admin;
  });

  it('WS 最大寿命兜底：到期强制关闭（4401，强制重取 ticket）', async () => {
    const ctx2 = await startCtx('life', { maxLifetimeMs: 400 });
    try {
      const u = mkUser(ctx2.db, 'life-a@tp.test');
      const t = await loginToken(ctx2.app, 'life-a@tp.test');
      const ticket = await getTicket(ctx2.app, t);
      const ws = await connectUser(ctx2.port, ticket);
      expect(await closedWith(ws)).toBe(4401);
      void u;
    } finally {
      await stopCtx(ctx2);
    }
  }, 10000);

  it('Origin 白名单：非白名单 4403；白名单/无 Origin（agent 式）放行', async () => {
    const ctx3 = await startCtx('origin', { allowedOrigins: ['https://good.example'] });
    try {
      const u = mkUser(ctx3.db, 'org-a@tp.test');
      const t = await loginToken(ctx3.app, 'org-a@tp.test');
      const ticket = await getTicket(ctx3.app, t);
      const evil = new WebSocket(`ws://127.0.0.1:${ctx3.port}/api/ws?ticket=${ticket}`, { headers: { origin: 'https://evil.example' } });
      expect(await closedWith(evil)).toBe(4403);
      // 被拒 origin 不得消耗 ticket 语义之外通道——再发一张
      const ticket2 = await getTicket(ctx3.app, t);
      const good = await connectUser(ctx3.port, ticket2, 'https://good.example');
      expect(good.readyState).toBe(WebSocket.OPEN);
      good.close();
      void u;
    } finally {
      await stopCtx(ctx3);
    }
  }, 15000);
});

describe('G4 帧上限与消息限速现状记录（architecture §6：maxPayload 1MB+每连接消息限速）', () => {
  it('[SPEC] 握手/帧资源上限：maxPayload 应为 1MB（实现为 5MB 则记录偏差）', async () => {
    // 规格核对型断言：>1MB 帧应被拒（maxPayload 1MB）。实现 5MB → 此断言失败=偏差取证。
    const proj = mkProject(ctx.db, id, '/home/tick/mp');
    const ag = mkAgent(ctx.db, id, proj.id);
    const ws = connectAgentRaw(ctx.port, ag.token);
    ws.on('error', () => undefined);
    await opened(ws);
    const big = JSON.stringify({ type: 'event_batch', task_id: 'T-1', events: [{ seq: 0, type: 'text', payload: { x: 'y'.repeat(2 * 1024 * 1024) } }] });
    const closeP = closedWith(ws);
    ws.send(big); // >1MB 帧
    const code = await Promise.race([closeP, sleep(800).then(() => 'alive' as const)]);
    expect(code, 'maxPayload should be 1MB per architecture §6').toBe(1009); // 1009=message too big
    ws.close();
  }, 15000);
});