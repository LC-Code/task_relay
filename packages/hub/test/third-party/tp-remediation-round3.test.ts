/**
 * 第三方验收 N：6d01c7d（schema 幂等）+ 6a46bbd（引导规则『库中无 admin 即提升』）增量复核。
 * 背景：存量卷仅有 pending 用户时无人可审批 → 下一次注册提升 admin+active；
 * schema CREATE TABLE/INDEX IF NOT EXISTS → 既有卷重启不崩溃、数据/索引/约束完好。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './helpers.js';
import { startCtx, stopCtx } from './helpers.js';
import { createUser, openDatabase } from '../../src/db/index.js';

let ctx: Ctx;

beforeAll(async () => {
  ctx = await startCtx('round3');
});
afterAll(async () => {
  await stopCtx(ctx);
});

describe('N1 引导规则『库中无 admin 即提升』（6a46bbd / PRD F1 死锁修复）', () => {
  it('存量卷仅有 pending 用户（无 admin）→ 下一次注册提升 admin+active，可立即登录并审批', async () => {
    const { app, db } = ctx;
    createUser(db, { email: 'legacy1@tp.test', password_hash: 'x', name: 'l1', role: 'user', status: 'pending' });
    createUser(db, { email: 'legacy2@tp.test', password_hash: 'x', name: 'l2', role: 'user', status: 'pending' });
    const r = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'promote@tp.test', password: 'longenough1', name: 'p' },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().user).toMatchObject({ role: 'admin', status: 'active' });
    // 提升者立即可登录（active）并执行审批（admin 端点）
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'promote@tp.test', password: 'longenough1' } });
    expect(login.statusCode).toBe(200);
    const tok = login.json().token as string;
    const legacy = db.prepare("SELECT id FROM users WHERE email='legacy1@tp.test'").get() as { id: number };
    const ap = await app.inject({
      method: 'POST',
      url: `/api/users/${legacy.id}/approve`,
      headers: { authorization: `Bearer ${tok}` },
      payload: { status: 'active' },
    });
    expect(ap.statusCode).toBe(200);
    expect((db.prepare('SELECT status FROM users WHERE id = ?').get(legacy.id) as { status: string }).status).toBe('active');
  });

  it('库中已有 admin → 注册不提升（user+pending 正常审批流）', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'after-admin@tp.test', password: 'longenough1', name: 'a' },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().user).toMatchObject({ role: 'user', status: 'pending' });
  });
});

describe('N2 schema 幂等（6d01c7d：既有卷重启不崩溃）', () => {
  it('同一文件二次 openDatabase → 不抛错；数据保留；索引与 UNIQUE 约束完好', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-tp-idem-'));
    const path = join(dir, 'hub.sqlite');
    const h1 = openDatabase(path);
    createUser(h1.db, { email: 'idem@tp.test', password_hash: 'x', name: 'i', role: 'user', status: 'active' });
    h1.close();

    const h2 = openDatabase(path); // 既有卷重开：IF NOT EXISTS 下不抛
    expect((h2.db.prepare("SELECT COUNT(*) AS n FROM users WHERE email='idem@tp.test'").get() as { n: number }).n).toBe(1);
    const idx = (h2.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name LIKE 'idx%'").get() as { n: number }).n;
    expect(idx, 'named indexes intact').toBeGreaterThanOrEqual(5);
    // 约束仍生效（重复 email 违反 UNIQUE）
    expect(() => createUser(h2.db, { email: 'idem@tp.test', password_hash: 'x', name: 'i2', role: 'user', status: 'active' })).toThrow();
    h2.close();
    rmSync(dir, { recursive: true, force: true });
  });
});