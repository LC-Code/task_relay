/**
 * 第三方验收 J：注册引导规则（首个注册用户 = admin+active，auth/routes.ts:67-74，commit 0c68d13）。
 * 依据：PRD F1「注册→待启用→管理员启用」——引导规则解决「无人可审批」死锁（首用户例外）；
 * 同时验证引导用户可执行 admin 端点并留审计。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './helpers.js';
import { startCtx, stopCtx } from './helpers.js';

let ctx: Ctx;

beforeAll(async () => {
  ctx = await startCtx('bootstrap');
});
afterAll(async () => {
  await stopCtx(ctx);
});

describe('J1 引导规则：首个注册用户 admin+active', () => {
  it('首注册 → role=admin, status=active，且可立即登录（无需审批）', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'first@tp.test', password: 'longenough1', name: 'first' },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().user).toMatchObject({ role: 'admin', status: 'active' });
    const login = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'first@tp.test', password: 'longenough1' } });
    expect(login.statusCode).toBe(200);
  });

  it('第二注册 → role=user, status=pending（正常审批流），登录 403 awaiting_approval', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'second@tp.test', password: 'longenough1', name: 'second' },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().user).toMatchObject({ role: 'user', status: 'pending' });
    const login = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'second@tp.test', password: 'longenough1' } });
    expect(login.statusCode).toBe(403);
    expect(login.json().error).toBe('awaiting_approval');
  });

  it('引导 admin 可执行审批端点并留审计（user_approve）', async () => {
    const login = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'first@tp.test', password: 'longenough1' } });
    const tok = login.json().token as string;
    const second = ctx.db.prepare("SELECT id FROM users WHERE email='second@tp.test'").get() as { id: number };
    const ap = await ctx.app.inject({
      method: 'POST',
      url: `/api/users/${second.id}/approve`,
      headers: { authorization: `Bearer ${tok}` },
      payload: { status: 'active' },
    });
    expect(ap.statusCode).toBe(200);
    const audit = ctx.db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='user_approve' AND actor_id = (SELECT id FROM users WHERE email='first@tp.test')")
      .get() as { n: number };
    expect(audit.n).toBe(1);
  });
});