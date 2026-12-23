/**
 * 预上传图片下载端点集成测试（聊一聊图片收发链路）：
 * GET /api/uploads/:id（用户 JWT，web 缩略图/灯箱显示）+ GET /api/agent/uploads/:id（agent key，聊天回合拉图）。
 * 独立文件独立 app 实例（限流桶隔离——rest.test.ts 已近 120/min 全局预算）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { generateAgentToken } from '../src/auth/tokens.js';
import { createAgent, createProject, createUser, openDatabase, type HubDb } from '../src/db/index.js';

const SECRET = 'upload-dl-secret-upload-dl-secret-1';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('img-bytes')]);
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dbDir: string;
let dataDir: string;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-updl-db-'));
  dataDir = mkdtempSync(join(tmpdir(), 'tr-updl-data-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

async function mkUser(email: string): Promise<{ id: number; token: string }> {
  const u = createUser(hub.db, { email, password_hash: hashPassword('longenough1'), name: 'n', role: 'user', status: 'active' });
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'longenough1' } });
  return { id: u.id, token: r.json().token as string };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** multipart 预上传（魔数 PNG）→ upload.id（文件真实落盘 dataDir） */
async function uploadPng(token: string, filename: string): Promise<number> {
  const boundary = '----trupdlboundary';
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([Buffer.from(head, 'utf8'), PNG, Buffer.from(tail, 'utf8')]);
  const r = await app.inject({
    method: 'POST',
    url: '/api/uploads',
    headers: { ...auth(token), 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: body,
  });
  expect(r.statusCode).toBe(201);
  return (r.json().upload as { id: number }).id;
}

describe('GET /api/uploads/:id（用户 JWT；聊天图片显示链路）', () => {
  it('属主 → 200 图片字节（inline 图片 + nosniff）', async () => {
    const { token } = await mkUser('updl-a@t.test');
    const id = await uploadPng(token, 'chat.png');
    const r = await app.inject({ method: 'GET', url: `/api/uploads/${id}`, headers: auth(token) });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('image/png');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(r.rawPayload)).toEqual(PNG);
  });

  it('IDOR/非法 id/未认证：他人上传 → 404；未知 id → 404；非数字 id → 404；无 token → 401', async () => {
    const a = await mkUser('updl-b@t.test');
    const b = await mkUser('updl-c@t.test');
    const idB = await uploadPng(b.token, 'b.png');
    const denied = await app.inject({ method: 'GET', url: `/api/uploads/${idB}`, headers: auth(a.token) });
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).toEqual({ error: 'not_found' });
    const unknown = await app.inject({ method: 'GET', url: '/api/uploads/999999', headers: auth(a.token) });
    expect(unknown.statusCode).toBe(404);
    const badId = await app.inject({ method: 'GET', url: '/api/uploads/abc', headers: auth(a.token) });
    expect(badId.statusCode).toBe(404);
    const noAuth = await app.inject({ method: 'GET', url: `/api/uploads/${idB}` });
    expect(noAuth.statusCode).toBe(401);
  });
});

describe('GET /api/agent/uploads/:id（agent key；聊天回合拉图链路）', () => {
  it('属主用户 agent → 200 图片字节；他人用户 agent → 404；无 key → 401', async () => {
    const a = await mkUser('updl-d@t.test');
    const b = await mkUser('updl-e@t.test');
    const idA = await uploadPng(a.token, 'chat-shot.png');

    const { token, hash } = generateAgentToken();
    const projA = createProject(hub.db, { user_id: a.id, name: 'pupdl', repo_path: '/wupdl', base_branch: 'm' });
    createAgent(hub.db, { user_id: a.id, project_id: projA.id, name: 'chat-agent', token_hash: hash, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    const ok = await app.inject({ method: 'GET', url: `/api/agent/uploads/${idA}`, headers: { 'x-agent-key': `Bearer ${token}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toContain('image/png');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(ok.rawPayload)).toEqual(PNG);

    const { token: t2, hash: h2 } = generateAgentToken();
    const projB = createProject(hub.db, { user_id: b.id, name: 'pupdl2', repo_path: '/wupdl2', base_branch: 'm' });
    createAgent(hub.db, { user_id: b.id, project_id: projB.id, name: 'other-agent', token_hash: h2, key_mask: 'm2', allowed_workdirs: [], max_concurrency: 1 });
    const denied = await app.inject({ method: 'GET', url: `/api/agent/uploads/${idA}`, headers: { 'x-agent-key': `Bearer ${t2}` } });
    expect(denied.statusCode).toBe(404); // 跨用户 → not_found 语义（IDOR 总规则）

    const noKey = await app.inject({ method: 'GET', url: `/api/agent/uploads/${idA}` });
    expect(noKey.statusCode).toBe(401);
    const badKey = await app.inject({ method: 'GET', url: `/api/agent/uploads/${idA}`, headers: { 'x-agent-key': 'Bearer wrong-token' } });
    expect(badKey.statusCode).toBe(401);
  });
});