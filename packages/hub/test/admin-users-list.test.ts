/**
 * GET /api/users 用户列表端点：仅 admin 可访问；返回 id/email/name/role/status，
 * 不得泄露 password_hash / token_version 等敏感列（web AdminPage 审批流依赖）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx } from './third-party/helpers.js';

let ctx: Ctx;
let adminToken: string;
let userToken: string;
let pendingId: number;

beforeAll(async () => {
  ctx = await startCtx('users-list');
  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'admin@ul.test', password: 'longenough1', name: 'admin' },
  });
  adminToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@ul.test', password: 'longenough1' } })
  ).json().token as string;

  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'second@ul.test', password: 'longenough1', name: 'second' },
  });
  pendingId = (ctx.db.prepare("SELECT id FROM users WHERE email='second@ul.test'").get() as { id: number }).id;

  await ctx.app.inject({
    method: 'POST',
    url: `/api/users/${pendingId}/approve`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { status: 'active' },
  });
  userToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'second@ul.test', password: 'longenough1' } })
  ).json().token as string;
});

afterAll(async () => {
  await stopCtx(ctx);
});

describe('GET /api/users', () => {
  it('admin → 200 列表含 status，且不泄露 password_hash/token_version', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/users', headers: { authorization: `Bearer ${adminToken}` } });
    expect(r.statusCode).toBe(200);
    const { users } = r.json() as { users: Array<Record<string, unknown>> };
    expect(Array.isArray(users)).toBe(true);
    expect(users).toHaveLength(2);
    expect(users).toContainEqual(expect.objectContaining({ id: pendingId, email: 'second@ul.test', status: 'active' }));
    for (const u of users) {
      expect(u).not.toHaveProperty('password_hash');
      expect(u).not.toHaveProperty('token_version');
    }
  });

  it('非 admin → 403', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/users', headers: { authorization: `Bearer ${userToken}` } });
    expect(r.statusCode).toBe(403);
  });

  it('无 token → 401', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/users' });
    expect(r.statusCode).toBe(401);
  });
});