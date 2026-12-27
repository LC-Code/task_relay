/**
 * 工作报告 REST 路由测试（T-138）：GET /api/stats/report（聚合版两级权限与筛选）、
 * GET/POST /api/stats/report/summary（AI 总结缓存语义与派发编排）。
 * wsHub.agentConnected/agentSend 经模块单例桩接（chat-rest.test.ts 既定注入点）——
 * 派发帧捕获断言 chat_id 基址偏移与 prompt/workdir 形态；回传落库由服务层单测与 WS 集成覆盖。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { REPORT_CHAT_ID_BASE, WorkReportSchema } from '@taskrelay/shared';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAgent, createProject, openDatabase, updateAgentHeartbeat, type HubDb } from '../src/db/index.js';
import { wsHub } from '../src/ws/gateway.js';

const SECRET = 'report-secret-report-secret-report-1';
let hub: HubDb;
let app: FastifyInstance;
let dataDir: string;
let dbDir: string;

const sentFrames: Array<{ agentId: number; frame: Record<string, unknown> }> = [];
const origAgentSend = wsHub.agentSend;
const origAgentConnected = wsHub.agentConnected;
let connected: Set<number>;

async function login(email: string, role: 'user' | 'admin' = 'user'): Promise<string> {
  hub.db
    .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
    .run(email, hashPassword('longenough1'), email.split('@')[0], role, 'active');
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'longenough1' } });
  expect(r.statusCode).toBe(200);
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const userIdOf = (email: string): number => (hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number }).id;

function seedTask(id: number, userId: number, projectId: number, status: string, createdAt: string, over: { agent_id?: number | null; result_summary?: string; error?: string } = {}): void {
  hub.db
    .prepare(
      `INSERT INTO tasks (id, public_id, user_id, project_id, agent_id, title, status, created_at, finished_at, result_summary, error, auto_commit_push)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      id,
      `T-${id}`,
      userId,
      projectId,
      over.agent_id ?? null,
      `task-${id}`,
      status,
      createdAt,
      status === 'done' || status === 'failed' ? createdAt : null,
      over.result_summary ?? null,
      over.error ?? null,
    );
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-report-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-report-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
  connected = new Set();
  wsHub.agentConnected = (agentId: number) => connected.has(agentId);
  wsHub.agentSend = (agentId: number, frame: Record<string, unknown>) => {
    sentFrames.push({ agentId, frame });
  };
});

afterAll(async () => {
  wsHub.agentSend = origAgentSend;
  wsHub.agentConnected = origAgentConnected;
  await app.close();
  hub.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(dbDir, { recursive: true, force: true });
});

let tokA: string;
let idA: number;
let tokB: string;
let idB: number;
let tokAdmin: string;
let idAdmin: number;
let projA: { id: number };
let projA2: { id: number };
let projB: { id: number };
let agentA1: { id: number };
let agentA2: { id: number };
/** repo_path 空项目里的 agent（workdir_not_configured 用例） */
let agentNoWd: { id: number };
/** 用户 B 的 agent（越权过滤 404 用例） */
let agentB1: { id: number };

beforeAll(async () => {
  tokA = await login('rp-a@b.co');
  idA = userIdOf('rp-a@b.co');
  tokB = await login('rp-b@b.co');
  idB = userIdOf('rp-b@b.co');
  tokAdmin = await login('rp-admin@b.co', 'admin');
  idAdmin = userIdOf('rp-admin@b.co');
  projA = createProject(hub.db, { user_id: idA, name: 'proj-a', repo_path: '/home/a/p1', base_branch: 'main' });
  projA2 = createProject(hub.db, { user_id: idA, name: 'proj-a2', repo_path: '/home/a/p2', base_branch: 'main' });
  projB = createProject(hub.db, { user_id: idB, name: 'proj-b', repo_path: '/home/b/p1', base_branch: 'main' });
  agentA1 = createAgent(hub.db, { user_id: idA, project_id: projA.id, name: 'agent-a1', token_hash: 'h-ra1', key_mask: 'm', allowed_workdirs: '/home/a', max_concurrency: 1 });
  agentA2 = createAgent(hub.db, { user_id: idA, project_id: projA2.id, name: 'agent-a2', token_hash: 'h-ra2', key_mask: 'm', allowed_workdirs: '/home/a', max_concurrency: 1 });
  // 空 repo_path 专用项目（workdir 三级链皆缺 → 409 workdir_not_configured 用例；
  // 与 projA2 隔离——agent-a2 挂 projA2 作回退派发目标，其 workdir 须可解析）
  const projEmpty = createProject(hub.db, { user_id: idA, name: 'proj-empty', repo_path: '/home/a/p3', base_branch: 'main' });
  agentNoWd = createAgent(hub.db, { user_id: idA, project_id: projEmpty.id, name: 'agent-nowd', token_hash: 'h-rnw', key_mask: 'm', allowed_workdirs: '/home/a', max_concurrency: 1 });
  hub.db.prepare("UPDATE projects SET repo_path = '' WHERE id = ?").run(projEmpty.id);
  agentB1 = createAgent(hub.db, { user_id: idB, project_id: projB.id, name: 'agent-b1', token_hash: 'h-rb1', key_mask: 'm', allowed_workdirs: '/home/b', max_concurrency: 1 });
  // 空 repo_path 项目（workdir 三级链皆缺 → 409 workdir_not_configured）
  const now = new Date().toISOString();
  updateAgentHeartbeat(hub.db, agentA1.id, { status: 'online', last_seen_at: now });
  updateAgentHeartbeat(hub.db, agentA2.id, { status: 'online', last_seen_at: now });
  updateAgentHeartbeat(hub.db, agentNoWd.id, { status: 'online', last_seen_at: now });
  // 任务seed：A 的完成/失败/待确认（projA，agent-a1 执行）+ B 的完成（越权可见性用）
  seedTask(901, idA, projA.id, 'done', '2026-12-20T02:00:00.000Z', { agent_id: agentA1.id, result_summary: '### 结论\n完成了 A 的改版' });
  seedTask(902, idA, projA.id, 'failed', '2026-12-21T02:00:00.000Z', { agent_id: agentA1.id, error: 'idle_timeout: 静默超限' });
  seedTask(903, idA, projA.id, 'waiting_confirm', '2026-12-22T02:00:00.000Z', { agent_id: agentA1.id });
  seedTask(904, idB, projB.id, 'done', '2026-12-20T03:00:00.000Z', { result_summary: 'B 的成果' });
  connected = new Set([agentA1.id, agentA2.id, agentNoWd.id]);
});

describe('GET /api/stats/report 两级权限与筛选', () => {
  it('未认证 401；非法参数 400（形状/历法/from>to/多余键）', async () => {
    const anon = await app.inject({ method: 'GET', url: '/api/stats/report' });
    expect(anon.statusCode).toBe(401);
    for (const qs of ['from=2026-13-99', 'from=2026-12-25&to=2026-12-20', 'from=yesterday', 'junk=1']) {
      const bad = await app.inject({ method: 'GET', url: `/api/stats/report?${qs}`, headers: auth(tokA) });
      expect(bad.statusCode).toBe(400);
    }
  });

  it('普通用户恒 mine：只聚合自己的任务；scope=global 静默降级', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/stats/report', headers: auth(tokA) });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(WorkReportSchema.parse(body)).toEqual(body);
    expect(body.scope).toBe('mine');
    expect(body.overview.total).toBe(3);
    const degraded = await app.inject({ method: 'GET', url: '/api/stats/report?scope=global', headers: auth(tokA) });
    expect(degraded.json().overview.total).toBe(3);
  });

  it('管理员缺省 global、scope=mine 可切', async () => {
    const glob = await app.inject({ method: 'GET', url: '/api/stats/report', headers: auth(tokAdmin) });
    expect(glob.json().scope).toBe('global');
    expect(glob.json().overview.total).toBe(4);
    const mine = await app.inject({ method: 'GET', url: '/api/stats/report?scope=mine', headers: auth(tokAdmin) });
    expect(mine.json().overview.total).toBe(0);
  });

  it('项目下钻：他人项目 404、本人项目过滤、管理员任意项目', async () => {
    const denied = await app.inject({ method: 'GET', url: `/api/stats/report?project_id=${projB.id}`, headers: auth(tokA) });
    expect(denied.statusCode).toBe(404);
    const own = await app.inject({ method: 'GET', url: `/api/stats/report?project_id=${projA.id}`, headers: auth(tokA) });
    expect(own.json().overview.total).toBe(3);
    const adminOther = await app.inject({ method: 'GET', url: `/api/stats/report?project_id=${projB.id}`, headers: auth(tokAdmin) });
    expect(adminOther.json().overview.total).toBe(1);
  });

  it('Agent 过滤：他人 agent 404、本人 agent 圈定任务', async () => {
    const denied = await app.inject({ method: 'GET', url: `/api/stats/report?agent_id=${agentB1.id}`, headers: auth(tokA) });
    expect(denied.statusCode).toBe(404);
    const own = await app.inject({ method: 'GET', url: `/api/stats/report?agent_id=${agentA1.id}`, headers: auth(tokA) });
    expect(own.json().overview.total).toBe(3);
    expect(own.json().completed[0].agent_name).toBe('agent-a1');
  });

  it('时间窗（含单日）过滤', async () => {
    const single = await app.inject({ method: 'GET', url: '/api/stats/report?from=2026-12-20&to=2026-12-20', headers: auth(tokA) });
    expect(single.json().overview.total).toBe(1);
    const ranged = await app.inject({ method: 'GET', url: '/api/stats/report?from=2026-12-21', headers: auth(tokA) });
    expect(ranged.json().overview.total).toBe(2);
    expect(ranged.json().from).toBe('2026-12-21');
  });
});

describe('GET /api/stats/report/summary 缓存查询', () => {
  it('无记录 → status=none；他人项目 → 404', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/stats/report/summary', headers: auth(tokA) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'none', scope: 'mine', summary: null, error: null, generated_at: null });
    const denied = await app.inject({ method: 'GET', url: `/api/stats/report/summary?project_id=${projB.id}`, headers: auth(tokA) });
    expect(denied.statusCode).toBe(404);
  });

  it('非法查询参数 → 400', async () => {
    const bad = await app.inject({ method: 'GET', url: '/api/stats/report/summary?from=2026-02-30', headers: auth(tokA) });
    expect(bad.statusCode).toBe(400);
  });
});

describe('POST /api/stats/report/summary 派发与缓存语义', () => {
  it('无在线连接 agent → 409 agent_offline（不落缓存行）', async () => {
    connected = new Set();
    const r = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: {} });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'agent_offline' });
    const n = (hub.db.prepare('SELECT COUNT(*) AS n FROM report_summaries').get() as { n: number }).n;
    expect(n).toBe(0);
    connected = new Set([agentA1.id, agentA2.id, agentNoWd.id]);
  });

  it('派发成功 → 200 pending + chat_assign 帧（chat_id=基址+id、prompt 含总结指令）', async () => {
    sentFrames.length = 0;
    const r = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: {} });
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe('pending');
    expect(sentFrames).toHaveLength(1);
    const { agentId, frame } = sentFrames[0]!;
    expect(agentId).toBe(agentA1.id);
    expect(frame.type).toBe('chat_assign');
    expect(Number(frame.chat_id)).toBeGreaterThanOrEqual(REPORT_CHAT_ID_BASE);
    expect(Number(frame.chat_id)).toBe(REPORT_CHAT_ID_BASE + Number(frame.message_id));
    expect(String(frame.prompt)).toContain('【工作报告 AI 总结 · 平台自动追加】');
    expect(String(frame.prompt)).toContain('### 结论');
    expect(String(frame.workdir)).toBe('/home/a/p1');
    const row = hub.db.prepare('SELECT status, dispatch_agent_id FROM report_summaries WHERE id = ?').get(Number(frame.message_id)) as {
      status: string;
      dispatch_agent_id: number;
    };
    expect(row).toEqual({ status: 'pending', dispatch_agent_id: agentA1.id });
  });

  it('pending 期间重复 POST → 原样返回 pending、不重复派发', async () => {
    sentFrames.length = 0;
    const r = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: {} });
    expect(r.json().status).toBe('pending');
    expect(sentFrames).toHaveLength(0);
  });

  it('回传 ready 后再 POST → 直接返回缓存；force=true → 重新派发', async () => {
    // 模拟 agent 回传（服务层直调——gateway 分流由 WS 集成测试覆盖）
    const row = hub.db.prepare("SELECT id FROM report_summaries WHERE status = 'pending' ORDER BY id DESC LIMIT 1").get() as { id: number };
    const reportService = await import('../src/services/report-service.js');
    reportService.handleSummaryReply(hub.db, { message_id: row.id, result: '## 总体进展\n本期完成 3 项工作。' }, agentA1.id, idA);
    sentFrames.length = 0;
    const cached = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: {} });
    expect(cached.json()).toMatchObject({ status: 'ready', summary: '## 总体进展\n本期完成 3 项工作。' });
    expect(sentFrames).toHaveLength(0);
    const forced = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: { force: true } });
    expect(forced.json().status).toBe('pending');
    expect(sentFrames).toHaveLength(1);
    // 同 id 复用（缓存行不膨胀）
    const n = (hub.db.prepare('SELECT COUNT(*) AS n FROM report_summaries').get() as { n: number }).n;
    expect(n).toBe(1);
  });

  it('范围变化 = 新缓存键（独立行、独立派发）', async () => {
    sentFrames.length = 0;
    const r = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: { from: '2026-12-20', to: '2026-12-21' } });
    expect(r.json().status).toBe('pending');
    expect(sentFrames).toHaveLength(1);
    const n = (hub.db.prepare('SELECT COUNT(*) AS n FROM report_summaries').get() as { n: number }).n;
    expect(n).toBe(2);
    // GET 查询各自独立
    const g1 = await app.inject({ method: 'GET', url: '/api/stats/report/summary', headers: auth(tokA) });
    const g2 = await app.inject({ method: 'GET', url: '/api/stats/report/summary?from=2026-12-20&to=2026-12-21', headers: auth(tokA) });
    expect(g1.json().status).toBe('pending');
    expect(g2.json().status).toBe('pending');
  });

  it('派发 agent workdir 三级链皆缺 → 409 workdir_not_configured', async () => {
    connected = new Set([agentNoWd.id]); // 只剩空 repo_path 项目的 agent 在线
    const r = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: { from: '2026-01-01', to: '2026-01-02' } });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'workdir_not_configured' });
    connected = new Set([agentA1.id, agentA2.id, agentNoWd.id]);
  });

  it('过滤 agent 在线优先派发它；离线回退其他在线 agent', async () => {
    sentFrames.length = 0;
    connected = new Set([agentA2.id]); // agent-a1 离线（连接 stub 移除）、agent-a2 在线
    const r = await app.inject({
      method: 'POST',
      url: '/api/stats/report/summary',
      headers: auth(tokA),
      payload: { agent_id: agentA1.id, from: '2026-02-01', to: '2026-02-02' },
    });
    expect(r.statusCode).toBe(200);
    expect(sentFrames[0]!.agentId).toBe(agentA2.id); // 回退
    connected = new Set([agentA1.id, agentA2.id]);
    sentFrames.length = 0;
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/stats/report/summary',
      headers: auth(tokA),
      payload: { agent_id: agentA1.id, from: '2026-03-01', to: '2026-03-02' },
    });
    expect(r2.statusCode).toBe(200);
    expect(sentFrames[0]!.agentId).toBe(agentA1.id); // 过滤 agent 优先
  });

  it('管理员 + 他人 agent 过滤：过滤仅圈定任务范围，派发候选不含跨属主 agent', async () => {
    // admin 自有项目+在线 agent（派发候选唯一来源）；agentB1 属用户 B——过滤合法（admin 全局）但不可作派发者
    const projAdmin = createProject(hub.db, { user_id: idAdmin, name: 'proj-admin', repo_path: '/home/admin/p', base_branch: 'main' });
    const adminAgent = createAgent(hub.db, { user_id: idAdmin, project_id: projAdmin.id, name: 'agent-admin', token_hash: 'h-radm', key_mask: 'm', allowed_workdirs: '/home/admin', max_concurrency: 1 });
    const now = new Date().toISOString();
    updateAgentHeartbeat(hub.db, adminAgent.id, { status: 'online', last_seen_at: now });
    connected = new Set([adminAgent.id]);
    sentFrames.length = 0;
    const r = await app.inject({
      method: 'POST',
      url: '/api/stats/report/summary',
      headers: auth(tokAdmin),
      payload: { scope: 'global', agent_id: agentB1.id, from: '2026-05-01', to: '2026-05-02' },
    });
    expect(r.statusCode).toBe(200);
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]!.agentId).toBe(adminAgent.id); // 跨属主过滤 agent 未入派发候选
  });

  it('归属与参数校验：他人项目/他人 agent 404、非法 body 400', async () => {
    const badProject = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: { project_id: projB.id } });
    expect(badProject.statusCode).toBe(404);
    const badAgent = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: { agent_id: agentB1.id } });
    expect(badAgent.statusCode).toBe(404);
    const badFrom = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: { from: '2026-12-25', to: '2026-12-20' } });
    expect(badFrom.statusCode).toBe(400);
    const extraKey = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: auth(tokA), payload: { junk: 1 } });
    expect(extraKey.statusCode).toBe(400);
  });
});