/**
 * T-113 清除附件缓存路由 + cache_clear/cache_cleared 帧集成测试：
 * - IDOR 权限：属主/管理员通过，他人 404（not_found 语义）；
 * - 前置守卫：离线 409 agent_offline；在线无 caps cache_clear → 409 cache_clear_unsupported；
 * - WS 闭环：POST clear-cache → agent 收 cache_clear 帧 → 回 cache_cleared → REST 200 freed_bytes；
 * - 收敛分支：agent 报失败 502 cache_clear_failed；等待中断线 409 agent_offline。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket as WSClient } from 'ws';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx, mkUser, mkProject, mkAgent, loginToken, connectAgent, once, sendJson, PASSWORD } from './third-party/helpers.js';

let ctx: Ctx;
let ownerToken: string;
let ownerId: number;
let adminToken: string;
let otherToken: string;
let otherId: number;
let projectId: number;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  ctx = await startCtx('clearcache');
  const owner = mkUser(ctx.db, 'cc-owner@st.test', 'user');
  ownerId = owner.id;
  ownerToken = await loginToken(ctx.app, 'cc-owner@st.test', PASSWORD);
  const admin = mkUser(ctx.db, 'cc-admin@st.test', 'admin');
  adminToken = await loginToken(ctx.app, 'cc-admin@st.test', PASSWORD);
  const other = mkUser(ctx.db, 'cc-other@st.test', 'user');
  otherId = other.id;
  otherToken = await loginToken(ctx.app, 'cc-other@st.test', PASSWORD);
  projectId = mkProject(ctx.db, ownerId).id;
});

afterAll(async () => {
  await stopCtx(ctx);
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** 连接 agent 并完成带 caps 的 hello（cache_clear 能力声明）；返回 socket */
async function connectAgentWithCaps(agentId: number, token: string, caps: string[]): Promise<WSClient> {
  // connectAgent 已在 open 时 resolve；不再二次 await opened（会等不到第二个 open 事件而悬挂）
  const ws = await connectAgent(ctx.port, token);
  sendJson(ws, {
    type: 'hello',
    protocol: 1,
    hostname: 'cc-host',
    version: '0.3.18',
    project_id: projectId,
    allowed_workdirs: [],
    max_concurrency: 1,
    running_tasks: [],
    completed_pending: [],
    caps,
  });
  await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
  void agentId;
  return ws;
}

describe('POST /api/agents/:id/clear-cache（T-113）', () => {
  it('属主 + 在线 + caps → 下发 cache_clear 帧，收 cache_cleared ack → 200 freed_bytes', async () => {
    const { agent, token } = mkAgent(ctx.db, ownerId, projectId);
    const ws = await connectAgentWithCaps(agent.id, token, ['upgrade', 'inject', 'cache_clear']);
    const received = once(ws, (m) => m.type === 'cache_clear', 'cache_clear');
    const req = ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(ownerToken), payload: {} });
    const frame = await received;
    expect(frame.type).toBe('cache_clear');
    sendJson(ws, { type: 'cache_cleared', ok: true, freed_bytes: 2048 });
    const res = await req;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, freed_bytes: 2048 });
    ws.close();
  });

  it('管理员（非属主）可清除 → 200', async () => {
    const { agent, token } = mkAgent(ctx.db, ownerId, projectId);
    const ws = await connectAgentWithCaps(agent.id, token, ['cache_clear']);
    void once(ws, (m) => m.type === 'cache_clear', 'cache_clear').then((frame) => {
      sendJson(ws, { type: 'cache_cleared', ok: true, freed_bytes: 0 });
      return frame;
    });
    const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(adminToken), payload: {} });
    expect(res.statusCode).toBe(200);
    ws.close();
  });

  it('IDOR：他人 → 404 not_found；未知 id → 404', async () => {
    const { agent } = mkAgent(ctx.db, ownerId, projectId);
    const denied = await ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(otherToken), payload: {} });
    expect(denied.statusCode).toBe(404);
    const missing = await ctx.app.inject({ method: 'POST', url: '/api/agents/999999/clear-cache', headers: auth(ownerToken), payload: {} });
    expect(missing.statusCode).toBe(404);
  });

  it('离线 → 409 agent_offline', async () => {
    const { agent } = mkAgent(ctx.db, ownerId, projectId);
    const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(ownerToken), payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('agent_offline');
  });

  it('在线但无 caps cache_clear（旧 agent）→ 409 cache_clear_unsupported', async () => {
    const { agent, token } = mkAgent(ctx.db, ownerId, projectId);
    const ws = await connectAgentWithCaps(agent.id, token, ['upgrade', 'inject']);
    const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(ownerToken), payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('cache_clear_unsupported');
    ws.close();
  });

  it('agent 报清除失败（ok=false）→ 502 cache_clear_failed', async () => {
    const { agent, token } = mkAgent(ctx.db, ownerId, projectId);
    const ws = await connectAgentWithCaps(agent.id, token, ['cache_clear']);
    void once(ws, (m) => m.type === 'cache_clear', 'cache_clear').then((frame) => {
      sendJson(ws, { type: 'cache_cleared', ok: false, error: 'disk_error' });
      return frame;
    });
    const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(ownerToken), payload: {} });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('cache_clear_failed');
    ws.close();
  });

  it('在途等待期间重连 supersede → 新连接补发 cache_clear，ack 收敛 200（旧连接迟到 close 不误报 409）', async () => {
    const { agent, token } = mkAgent(ctx.db, ownerId, projectId);
    const ws1 = await connectAgent(ctx.port, token);
    sendJson(ws1, {
      type: 'hello',
      protocol: 1,
      hostname: 'cc-host-1',
      version: '0.3.18',
      project_id: projectId,
      allowed_workdirs: [],
      max_concurrency: 1,
      running_tasks: [],
      completed_pending: [],
      caps: ['cache_clear'],
    });
    await once(ws1, (m) => m.type === 'hello_ok', 'hello_ok ws1');
    const req = ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(ownerToken), payload: {} });
    await sleep(100); // 帧已发于 ws1、等待挂起中
    // 新连接取代旧连接（hello → hub 补发 cache_clear 到新连接）；补发监听先于 hello 挂好防帧竞态
    const ws2 = await connectAgent(ctx.port, token);
    const resentP = once(ws2, (m) => m.type === 'cache_clear', 'resent cache_clear');
    sendJson(ws2, {
      type: 'hello',
      protocol: 1,
      hostname: 'cc-host-2',
      version: '0.3.18',
      project_id: projectId,
      allowed_workdirs: [],
      max_concurrency: 1,
      running_tasks: [],
      completed_pending: [],
      caps: ['cache_clear'],
    });
    await once(ws2, (m) => m.type === 'hello_ok', 'hello_ok ws2');
    const resent = await resentP;
    expect(resent.type).toBe('cache_clear');
    sendJson(ws2, { type: 'cache_cleared', ok: true, freed_bytes: 7 });
    const res = await req;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, freed_bytes: 7 });
    ws1.close();
    ws2.close();
  });

  it('等待 ack 期间断线 → 409 agent_offline（收敛不悬挂）', async () => {
    const { agent, token } = mkAgent(ctx.db, ownerId, projectId);
    const ws = await connectAgentWithCaps(agent.id, token, ['cache_clear']);
    const req = ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(ownerToken), payload: {} });
    await sleep(100); // 帧已下发、等待挂起中
    ws.close();
    const res = await req;
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('agent_offline');
  });

  it('审计：成功清除写 agent_cache_clear 审计行', async () => {
    const { agent, token } = mkAgent(ctx.db, ownerId, projectId);
    const ws = await connectAgentWithCaps(agent.id, token, ['cache_clear']);
    void once(ws, (m) => m.type === 'cache_clear', 'cache_clear').then((frame) => {
      sendJson(ws, { type: 'cache_cleared', ok: true, freed_bytes: 1 });
      return frame;
    });
    const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${agent.id}/clear-cache`, headers: auth(ownerToken), payload: {} });
    expect(res.statusCode).toBe(200);
    const rows = ctx.db.prepare("SELECT action FROM audit_logs WHERE target = ? AND action LIKE 'agent_cache_clear%'").all(String(agent.id)) as Array<{ action: string }>;
    expect(rows.some((r) => r.action === 'agent_cache_clear')).toBe(true);
    ws.close();
  });
});