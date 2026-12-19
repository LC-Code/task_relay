/**
 * 第三方验收测试公共设施（独立于实现者测试；只新建本目录文件，不改 src/ 与既有 test/）。
 * 规格来源：docs/architecture.md §3-§7、docs/client-connection.md §1.3-§1.7/§5/§6、docs/PRD.md F1-F9/§4。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import type { WebSocket as WSClient } from 'ws';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { buildApp, type AppOptions } from '../../src/app.js';
import { generateAgentToken } from '../../src/auth/tokens.js';
import { hashPassword } from '../../src/auth/password.js';
import {
  createAgent,
  createProject,
  createTask,
  createUser,
  openDatabase,
  type HubDb,
} from '../../src/db/index.js';

export interface Ctx {
  hub: HubDb;
  db: Database.Database;
  app: FastifyInstance;
  port: number;
  dataDir: string;
  dbDir: string;
  secret: string;
}

export async function startCtx(name: string, gateway?: AppOptions['gateway']): Promise<Ctx> {
  const dbDir = mkdtempSync(join(tmpdir(), `tr-tp-${name}-db-`));
  const dataDir = mkdtempSync(join(tmpdir(), `tr-tp-${name}-data-`));
  const hub = openDatabase(join(dbDir, 'hub.sqlite'));
  const secret = `third-party-acceptance-secret-${name}`;
  const app = await buildApp({ db: hub.db, jwtSecret: secret, dataDir, gateway });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  return { hub, db: hub.db, app, port, dataDir, dbDir, secret };
}

export async function stopCtx(ctx: Ctx): Promise<void> {
  await ctx.app.close();
  ctx.hub.close();
  rmSync(ctx.dbDir, { recursive: true, force: true });
  rmSync(ctx.dataDir, { recursive: true, force: true });
}

export const PASSWORD = 'longenough1';

/** 直接建 active 用户（绕开注册路由限速；注册限速另有专门测试） */
export function mkUser(db: Database.Database, email: string, role: 'admin' | 'user' = 'user'): { id: number } {
  return createUser(db, { email, password_hash: hashPassword(PASSWORD), name: email.split('@')[0]!, role, status: 'active' });
}

export async function loginToken(app: FastifyInstance, email: string, password = PASSWORD): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  if (r.statusCode !== 200) throw new Error(`login failed ${email}: ${r.statusCode} ${r.body}`);
  return r.json().token as string;
}

export function mkProject(db: Database.Database, userId: number, repoPath = '/home/u/proj') {
  return createProject(db, { user_id: userId, name: `p-${userId}-${repoPath}`, repo_path: repoPath, base_branch: 'main' });
}

export function mkAgent(db: Database.Database, userId: number, projectId: number, maxConcurrency = 1) {
  const { token, hash, mask } = generateAgentToken();
  const agent = createAgent(db, {
    user_id: userId,
    project_id: projectId,
    name: `ag-${userId}-${Math.random().toString(36).slice(2, 8)}`,
    token_hash: hash,
    key_mask: mask,
    allowed_workdirs: [],
    max_concurrency: maxConcurrency,
  });
  return { agent, token };
}

export function mkTask(db: Database.Database, userId: number, projectId: number, title = 't') {
  return createTask(db, {
    user_id: userId,
    project_id: projectId,
    title,
    description: 'desc',
    priority: 'medium',
    permission_mode: null,
    timeout_s: null,
    max_budget_usd: null,
    auto_commit_push: 1,
    followup_of: null,
    parent_source: null,
  });
}

export function statusOf(db: Database.Database, taskId: number): string {
  return (db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId) as { status: string }).status;
}

export const authHeader = (token: string) => ({ authorization: `Bearer ${token}` });

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* ---------- WS 工具 ---------- */

export function connectAgent(port: number, token: string): Promise<WSClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    // 服务端可能在 open 前/时立即 close（4401/4403/4429）——由调用方用 closedWith 处理
    ws.once('close', () => reject(new Error('closed_before_open')));
  });
}

export function connectAgentRaw(port: number, token: string | null): WSClient {
  const headers = token === null ? {} : { authorization: `Bearer ${token}` };
  return new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers });
}

export async function connectUser(port: number, ticket: string, origin?: string): Promise<WSClient> {
  const opts = origin ? { headers: { origin } } : undefined;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`, opts);
  await new Promise((resolve, reject) => {
    ws.once('open', () => resolve(undefined));
    ws.once('error', reject);
  });
  return ws;
}

export async function getTicket(app: FastifyInstance, jwt: string): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: authHeader(jwt) });
  if (r.statusCode !== 200) throw new Error(`ticket failed: ${r.statusCode}`);
  return r.json().ticket as string;
}

export function once(socket: WSClient, pred: (m: Record<string, unknown>) => boolean, label = 'msg', timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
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
}

export function closedWith(socket: WSClient): Promise<number> {
  return new Promise((resolve) => socket.on('close', (code: number) => resolve(code)));
}

export function opened(socket: WSClient): Promise<void> {
  return new Promise((resolve) => socket.once('open', () => resolve()));
}

/** 收集 socket 接下来 ms 毫秒内收到的全部 JSON 帧 */
export async function collect(socket: WSClient, ms: number): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  const handler = (raw: Buffer): void => {
    try {
      out.push(JSON.parse(String(raw)) as Record<string, unknown>);
    } catch {
      /* ignore */
    }
  };
  socket.on('message', handler);
  await sleep(ms);
  socket.off('message', handler);
  return out;
}

export interface HelloOverrides {
  protocol?: number;
  hostname?: string;
  version?: string;
  project_id?: number;
  allowed_workdirs?: string[];
  max_concurrency?: number;
  running_tasks?: string[];
  completed_pending?: string[];
}

export function helloFrame(p: HelloOverrides = {}): string {
  return JSON.stringify({
    type: 'hello',
    protocol: p.protocol ?? 1,
    hostname: p.hostname ?? 'test-host',
    version: p.version ?? '0.1.0',
    project_id: p.project_id ?? 1,
    allowed_workdirs: p.allowed_workdirs ?? [],
    max_concurrency: p.max_concurrency ?? 1,
    running_tasks: p.running_tasks ?? [],
    completed_pending: p.completed_pending ?? [],
  });
}

export function sendJson(socket: WSClient, obj: Record<string, unknown>): void {
  socket.send(JSON.stringify(obj));
}

/** 连接 agent 并完成 hello，返回 hello_ok 后的 socket（已消费 hello_ok） */
export async function agentHello(port: number, token: string, overrides: HelloOverrides = {}): Promise<WSClient> {
  const ws = await connectAgent(port, token);
  const okP = once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
  ws.send(helloFrame(overrides));
  await okP;
  return ws;
}

/**
 * 连接+hello，并在 hello 发出前就挂好收集器——hello_ok 与同 tick 派发的
 * assign/reconcile_reject 等帧不会漏采（竞态防护，参照 cc §1.5 握手语义）。
 * 返回 hello 后 windowMs 窗口内收到的全部帧（含 hello_ok 本身）。
 */
export async function agentHelloCapture(
  port: number,
  token: string,
  overrides: HelloOverrides = {},
  windowMs = 700,
): Promise<{ ws: WSClient; frames: Array<Record<string, unknown>> }> {
  const ws = await connectAgent(port, token);
  const framesP = collect(ws, windowMs);
  ws.send(helloFrame(overrides));
  await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
  const frames = await framesP;
  return { ws, frames };
}

/** multipart 构造（与实现者测试同构，独立复制避免依赖其工具） */
export function multipartBody(
  fields: Record<string, string>,
  file: { filename: string; content: Buffer; contentType?: string },
): { body: Buffer; boundary: string } {
  const boundary = '----trtpboundary999';
  let head = '';
  for (const [k, v] of Object.entries(fields)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.contentType ?? 'application/octet-stream'}\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  return { body: Buffer.concat([Buffer.from(head, 'utf8'), file.content, Buffer.from(tail, 'utf8')]), boundary };
}