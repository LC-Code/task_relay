/**
 * agent.status 实时推送：hello 置 online 时向属主用户推送（agent_id 字符串，帧 schema 要求）；
 * 连接关闭即推 offline（不再等离线扫描）。Web Agents 页/看板据此免刷新更新在线状态。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket as WSClient } from 'ws';
import { WebSocket } from 'ws';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { generateAgentToken } from '../src/auth/tokens.js';
import { createAgent, createProject, openDatabase, type HubDb } from '../src/db/index.js';

const SECRET = 'integration-secret-agent-status-1';
let hub: HubDb;
let db: import('better-sqlite3').Database;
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

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-agent-status-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  db = hub.db;
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
});

describe('agent.status 实时推送', () => {
  it('hello 置 online → 用户侧收 agent.status=online（agent_id 字符串）；连接关闭 → offline', async () => {
    await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'as@b.co', password: 'longenough1', name: 'n' } });
    const u = db.prepare("SELECT id FROM users WHERE email='as@b.co'").get() as { id: number };
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(u.id);
    const jwt = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'as@b.co', password: 'longenough1' } })).json().token as string;
    const p = createProject(hub.db, { user_id: u.id, name: 'p', repo_path: '/home/u/proj', base_branch: 'main' });
    const { token, hash } = generateAgentToken();
    const agent = createAgent(hub.db, {
      user_id: u.id,
      project_id: p.id,
      name: 'a',
      token_hash: hash,
      key_mask: 'm',
      allowed_workdirs: ['/home/u'],
      max_concurrency: 1,
    });

    const ticket = (await app.inject({ method: 'POST', url: '/api/ws/ticket', headers: { authorization: `Bearer ${jwt}` } })).json().ticket as string;
    const userWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${ticket}`);
    await new Promise((r) => userWs.once('open', r));

    const onlineP = once(userWs, (m) => m.type === 'agent.status' && m.status === 'online', 'online');
    const agentWs = new WebSocket(`ws://127.0.0.1:${port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => agentWs.once('open', r));
    agentWs.send(JSON.stringify({
      type: 'hello', protocol: 1, hostname: 'h', version: '0.1.0', project_id: p.id,
      allowed_workdirs: ['/home/u'], max_concurrency: 1, running_tasks: [], completed_pending: [],
    }));
    const online = await onlineP;
    expect(online.agent_id).toBe(String(agent.id));

    const offlineP = once(userWs, (m) => m.type === 'agent.status' && m.status === 'offline', 'offline');
    agentWs.close();
    const offline = await offlineP;
    expect(offline.agent_id).toBe(String(agent.id));
    userWs.close();
  });
});