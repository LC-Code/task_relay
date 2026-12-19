import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDatabase, type HubDb } from '../src/db/index.js';

const SECRET = 'wechat-secret-wechat-secret-wechat-1';
let hub: HubDb;
let app: FastifyInstance;
let dbDir: string;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-wx-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.ready();
  hub.db.prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?,?,?,?,?)')
    .run('wx@b.co', hashPassword('longenough1'), 'w', 'user', 'active');
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'wx@b.co', password: 'longenough1' } });
  (globalThis as { wxToken?: string }).wxToken = r.json().token;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  delete process.env.WECHAT_CODE2SESSION_URL;
});

const tok = () => ({ authorization: `Bearer ${(globalThis as { wxToken?: string }).wxToken}` });

describe('wechat 契约（B8）', () => {
  it('无 code2session 配置 → 501', async () => {
    delete process.env.WECHAT_CODE2SESSION_URL;
    const r = await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'x' } });
    expect(r.statusCode).toBe(501);
  });

  it('未绑定 → 409 need_bind + bind_ticket；bind 须认证 JWT 且 ticket 单次', async () => {
    process.env.WECHAT_CODE2SESSION_URL = 'http://stub';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ openid: 'ox-smoke' }) })) as unknown as typeof fetch);
    const first = await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'code-1' } });
    expect(first.statusCode).toBe(409);
    expect(first.json().need_bind).toBe(true);
    const ticket = first.json().bind_ticket as string;
    // 未认证 bind → 401
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat/bind', payload: { bind_ticket: ticket } })).statusCode).toBe(401);
    // 认证 bind → 201
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat/bind', headers: tok(), payload: { bind_ticket: ticket } })).statusCode).toBe(201);
    // ticket 单次-use
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat/bind', headers: tok(), payload: { bind_ticket: ticket } })).statusCode).toBe(401);
    // 已绑定 → 直接签发 JWT
    const again = await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'code-2' } });
    expect(again.statusCode).toBe(200);
    expect(again.json().token.length).toBeGreaterThan(20);
  });

  it('openid 永不接受客户端传入（strict）；code2session 失败 502', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ openid: 'ox2' }) })) as unknown as typeof fetch);
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'c', openid: 'evil' } })).statusCode).toBe(400);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })) as unknown as typeof fetch);
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'c' } })).statusCode).toBe(502);
  });
});
