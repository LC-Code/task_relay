/**
 * 工作报告 AI 总结 WS 集成测试（T-138）：全链路——agent 连接后 POST 派发 chat_assign
 * （chat_id = REPORT_CHAT_ID_BASE + 行 id）→ agent 零改动原样回传 chat_reply/chat_fail →
 * gateway 基址分流落缓存 → GET /api/stats/report/summary 取回结果。验证「agent 端零改动」
 * 前提成立：chat_id/message_id 对执行侧为不透明值，纯对话通道（chat-runner 语义）承载总结回合。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket as WSClient } from 'ws';
import { WebSocket } from 'ws';
import type { FastifyInstance } from 'fastify';
import { REPORT_CHAT_ID_BASE } from '@taskrelay/shared';
import { buildApp } from '../src/app.js';
import { generateAgentToken, signSession } from '../src/auth/tokens.js';
import { createAgent, createProject, createTask, createUser, openDatabase, type HubDb } from '../src/db/index.js';

const SECRET = 'report-ws-secret-report-ws-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dbDir: string;

const once = (socket: WSClient, pred: (m: Record<string, unknown>) => boolean, label = 'msg', timeoutMs = 4000): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`once timeout: ${label}`)), timeoutMs);
    const handler = (raw: Buffer): void => {
      const m = JSON.parse(String(raw)) as Record<string, unknown>;
      if (pred(m)) {
        clearTimeout(timer);
        socket.off('message', handler);
        resolve(m);
      }
    };
    socket.on('message', handler);
  });

/** 直建 active 用户 + 自签 JWT（绕开注册限流） */
async function seedUser(email: string): Promise<{ userId: number; jwt: string }> {
  const u = createUser(hub.db, { email, password_hash: 'h', name: 'n', role: 'user', status: 'active' });
  const jwt = await signSession(SECRET, { id: u.id, role: 'user', tv: u.token_version });
  return { userId: u.id, jwt };
}

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-report-ws-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
});

async function setup(email: string): Promise<{ userId: number; jwt: string; agentToken: string; projectId: number }> {
  const { userId, jwt } = await seedUser(email);
  const p = createProject(hub.db, { user_id: userId, name: 'p', repo_path: '/home/u/proj', base_branch: 'main' });
  const { token, hash } = generateAgentToken();
  createAgent(hub.db, { user_id: userId, project_id: p.id, name: 'a', token_hash: hash, key_mask: 'm', allowed_workdirs: '/home/u', max_concurrency: 1 });
  const task = createTask(hub.db, { user_id: userId, project_id: p.id, title: '完成改版', description: 'd', priority: 'medium', permission_mode: null, timeout_s: 600, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
  hub.db
    .prepare("UPDATE tasks SET status = 'done', finished_at = datetime('now'), result_summary = '### 结论\n改版完成' WHERE id = ?")
    .run(task.id);
  return { userId, jwt, agentToken: token, projectId: p.id };
}

const connectAgent = async (token: string): Promise<WSClient> => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise((r) => ws.once('open', r));
  return ws;
};

/** 轮询 GET summary 直到状态离开 pending（回传处理与查询间的竞态兜底） */
async function waitSummary(jwt: string, qs: string, want: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 40; i++) {
    const r = await app.inject({ method: 'GET', url: `/api/stats/report/summary${qs}`, headers: { authorization: `Bearer ${jwt}` } });
    const body = r.json() as Record<string, unknown>;
    if (body.status === want) return body;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`summary never reached ${want}`);
}

describe('工作报告 AI 总结 WS 全链路', () => {
  it('POST 派发 → agent 收 chat_assign（基址 chat_id）→ chat_reply 回传 → GET ready', async () => {
    const { jwt, agentToken, projectId } = await setup('rws-1@b.co');
    const agentWs = await connectAgent(agentToken);
    agentWs.send(
      JSON.stringify({
        type: 'hello', protocol: 1, hostname: 'h', version: '0.3.26', project_id: projectId,
        allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [],
      }),
    );
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');

    const post = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: { authorization: `Bearer ${jwt}` }, payload: {} });
    expect(post.statusCode).toBe(200);
    expect(post.json().status).toBe('pending');

    // agent 收到的派发帧：chat_assign、chat_id 基址偏移、prompt 含总结指令（agent 端零改动透明回传）
    const assign = await once(agentWs, (m) => m.type === 'chat_assign', 'chat_assign');
    expect(Number(assign.chat_id)).toBeGreaterThanOrEqual(REPORT_CHAT_ID_BASE);
    expect(String(assign.prompt)).toContain('【工作报告 AI 总结 · 平台自动追加】');
    expect(String(assign.workdir)).toBe('/home/u/proj');

    // pending 期间重复 POST → 不再派发（agent 侧只应收一条 chat_assign）
    const dup = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: { authorization: `Bearer ${jwt}` }, payload: {} });
    expect(dup.json().status).toBe('pending');
    agentWs.send(JSON.stringify({ type: 'chat_reply', chat_id: assign.chat_id, message_id: assign.message_id, session_id: 'cli-r1', result: '## 总体进展\n本期完成改版一项工作。' }));

    const ready = await waitSummary(jwt, '', 'ready');
    expect(ready.summary).toBe('## 总体进展\n本期完成改版一项工作。');
    expect(typeof ready.generated_at).toBe('string');
    // ready 缓存复用：再 POST 不产生新派发
    const cached = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: { authorization: `Bearer ${jwt}` }, payload: {} });
    expect(cached.json().status).toBe('ready');
    agentWs.close();
  });

  it('chat_fail 回传 → failed{reason}（可重试语义）；他人 agent 回传 not_found 不消解回合', async () => {
    const { jwt, agentToken, projectId } = await setup('rws-2@b.co');
    const { token: otherToken, hash: otherHash } = generateAgentToken();
    createAgent(hub.db, { user_id: (hub.db.prepare("SELECT id FROM users WHERE email = 'rws-2@b.co'").get() as { id: number }).id, project_id: projectId, name: 'other', token_hash: otherHash, key_mask: 'm', allowed_workdirs: '/home/u', max_concurrency: 1 });
    const agentWs = await connectAgent(agentToken);
    agentWs.send(
      JSON.stringify({
        type: 'hello', protocol: 1, hostname: 'h', version: '0.3.26', project_id: projectId,
        allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [],
      }),
    );
    await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');

    const post = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: { authorization: `Bearer ${jwt}` }, payload: {} });
    expect(post.json().status).toBe('pending');
    const assign = await once(agentWs, (m) => m.type === 'chat_assign', 'chat_assign');

    // 他人 agent 回传 → 归属校验拒绝（回合保持 pending）
    const otherWs = await connectAgent(otherToken);
    otherWs.send(
      JSON.stringify({
        type: 'hello', protocol: 1, hostname: 'h2', version: '0.3.26', project_id: projectId,
        allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [],
      }),
    );
    await once(otherWs, (m) => m.type === 'hello_ok', 'hello_ok other');
    otherWs.send(JSON.stringify({ type: 'chat_reply', chat_id: assign.chat_id, message_id: assign.message_id, session_id: 'x', result: '串话正文' }));
    await new Promise((r) => setTimeout(r, 200));
    const still = await app.inject({ method: 'GET', url: '/api/stats/report/summary', headers: { authorization: `Bearer ${jwt}` } });
    expect(still.json().status).toBe('pending');

    // 派发 agent 回 chat_fail → failed{reason}（reason 枚举钉死：活性熔断走 timeout+detail）
    agentWs.send(JSON.stringify({ type: 'chat_fail', chat_id: assign.chat_id, message_id: assign.message_id, reason: 'timeout', detail: '静默超限' }));
    const failed = await waitSummary(jwt, '', 'failed');
    expect(failed.error).toBe('timeout');
    expect(failed.summary).toBeNull();
    // 失败后 force 重新生成 → 新派发（同 id 复用行）
    const retry = await app.inject({ method: 'POST', url: '/api/stats/report/summary', headers: { authorization: `Bearer ${jwt}` }, payload: { force: true } });
    expect(retry.json().status).toBe('pending');
    const assign2 = await once(agentWs, (m) => m.type === 'chat_assign', 'chat_assign retry');
    expect(assign2.chat_id).toBe(assign.chat_id);
    agentWs.close();
    otherWs.close();
  });
});