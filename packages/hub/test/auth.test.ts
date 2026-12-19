import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { buildApp } from '../src/app.js';
import { generateAgentToken, hashAgentToken, signSession, verifySession } from '../src/auth/tokens.js';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import { openDatabase, type HubDb } from '../src/db/index.js';
import { createUser, getUserByEmail, insertAuditLog } from '../src/db/index.js';

const SECRET = 'test-secret-test-secret-test-secret-1';
let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-auth-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

describe('password（scrypt 显式参数）', () => {
  it('hash/verify 往返；错误密码 false；格式含参数与盐', async () => {
    const h = await hashPassword('longenough1');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(h.split('$').length).toBe(6);
    expect(await verifyPassword('longenough1', h)).toBe(true);
    expect(await verifyPassword('longenough2', h)).toBe(false);
  });

  it('同密码两次 hash 不同（盐随机）', async () => {
    const a = await hashPassword('longenough1');
    const b = await hashPassword('longenough1');
    expect(a).not.toBe(b);
    expect(await verifyPassword('longenough1', a)).toBe(true);
    expect(await verifyPassword('longenough1', b)).toBe(true);
  });

  it('畸形存储格式 verify 返回 false 不抛', async () => {
    expect(await verifyPassword('x', 'garbage')).toBe(false);
    expect(await verifyPassword('x', '')).toBe(false);
  });
});

describe('tokens（JWT + agent token）', () => {
  it('sign/verify 往返含 token_version', async () => {
    const t = await signSession(SECRET, { id: 1, role: 'user', tv: 3 });
    const claims = await verifySession(SECRET, t);
    expect(claims).toMatchObject({ id: 1, role: 'user', tv: 3 });
  });

  it('过期/篡改/异密钥均拒', async () => {
    const t = await signSession(SECRET, { id: 1, role: 'user', tv: 1 }, -1);
    await expect(verifySession(SECRET, t)).rejects.toThrow();
    const t2 = await signSession(SECRET, { id: 1, role: 'user', tv: 1 });
    const parts = t2.split('.');
    const tampered = `${parts[0]}.${parts[1]}.AAAA${parts[2].slice(4)}`;
    await expect(verifySession(SECRET, tampered)).rejects.toThrow();
    await expect(verifySession('other-secret-other-secret-other-secret-1', t2)).rejects.toThrow();
  });

  it('agent token：tr_ 前缀 + ≥120bit；hash 小写 64hex；mask 格式', () => {
    const { token, hash, mask } = generateAgentToken();
    expect(token.startsWith('tr_')).toBe(true);
    expect(token.length).toBeGreaterThanOrEqual(3 + 20);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashAgentToken(token)).toBe(hash);
    expect(mask.startsWith('tr_')).toBe(true);
    expect(mask).toContain('••••');
    expect(mask).not.toContain(token.slice(3, -4)); // 中段不泄露
  });
});

describe('auth 路由（inject）', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => {
    app = await buildApp({ db, jwtSecret: SECRET });
    await app.ready();
  });
  afterEach(async () => app.close());

  const reg = (email: string) => app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: 'longenough1', name: 'n' } });
  const login = (email: string, password = 'longenough1') => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });

  it('引导规则：首注册 admin+active；后续注册 pending；重复 email 409', async () => {
    const first = await reg('a@b.co');
    expect(first.statusCode).toBe(201);
    expect(first.json().user).toMatchObject({ role: 'admin', status: 'active' });
    const second = await reg('b@b.co');
    expect(second.statusCode).toBe(201);
    expect(second.json().user).toMatchObject({ role: 'user', status: 'pending' });
    expect((await reg('a@b.co')).statusCode).toBe(409);
  });

  it('存量卷仅有 pending 用户时：下一次注册提升为 admin（无人可审批场景修复）', async () => {
    createUser(db, { email: 'old-pending@b.co', password_hash: 'h', name: 'o', role: 'user', status: 'pending' });
    const r = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'new@b.co', password: 'longenough1', name: 'n' } });
    expect(r.statusCode).toBe(201);
    expect(r.json().user).toMatchObject({ role: 'admin', status: 'active' });
  });

  it('pending 登录 403 待启用；disabled 403', async () => {
    await reg('a@b.co'); // 首注册 admin
    await reg('pend@b.co'); // 第二注册 pending
    expect((await login('pend@b.co')).statusCode).toBe(403);
    const adminToken = (await login('a@b.co')).json().token;
    const u = getUserByEmail(db, 'pend@b.co')!;
    const approve = await app.inject({ method: 'POST', url: `/api/users/${u.id}/approve`, headers: { authorization: `Bearer ${adminToken}` }, payload: { status: 'disabled' } });
    expect(approve.statusCode).toBe(200);
    expect((await login('pend@b.co')).statusCode).toBe(403);
  });

  it('审批后登录成功；统一文案防枚举', async () => {
    await reg('a@b.co');
    const u = getUserByEmail(db, 'a@b.co')!;
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(u.id);
    const ok = await login('a@b.co');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().token.length).toBeGreaterThan(20);
    const bad = await login('a@b.co', 'wrongpassword1');
    const unknown = await login('nobody@b.co');
    expect(bad.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(bad.json().error).toBe(unknown.json().error); // 统一文案
  });

  it('logout/改密使旧 token 失效（token_version）', async () => {
    await reg('a@b.co');
    const u = getUserByEmail(db, 'a@b.co')!;
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(u.id);
    const token = (await login('a@b.co')).json().token;
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect(me.statusCode).toBe(200);
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${token}` } });
    expect(out.statusCode).toBe(204);
    const after = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect(after.statusCode).toBe(401);
  });

  it('改密后旧 token 失效', async () => {
    await reg('a@b.co');
    const u = getUserByEmail(db, 'a@b.co')!;
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(u.id);
    const token = (await login('a@b.co')).json().token;
    const ch = await app.inject({ method: 'POST', url: '/api/auth/password', headers: { authorization: `Bearer ${token}` }, payload: { old_password: 'longenough1', new_password: 'evenlonger2' } });
    expect(ch.statusCode).toBe(204);
    const after = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect(after.statusCode).toBe(401);
    expect((await login('a@b.co', 'evenlonger2')).statusCode).toBe(200);
  });

  it('admin 端点：非 admin 403；approve/role/reset-password 生效', async () => {
    const admin = createUser(db, { email: 'admin@b.co', password_hash: await hashPassword('adminpass1'), name: 'adm', role: 'admin', status: 'active' });
    await reg('u@b.co');
    const user = getUserByEmail(db, 'u@b.co')!;
    const adminToken = (await login('admin@b.co', 'adminpass1')).json().token;
    const userToken = (await (async () => {
      db.prepare("UPDATE users SET status='active' WHERE id=?").run(user.id);
      return login('u@b.co');
    })()).json().token;
    const forbidden = await app.inject({ method: 'POST', url: `/api/users/${user.id}/approve`, headers: { authorization: `Bearer ${userToken}` }, payload: { status: 'active' } });
    expect(forbidden.statusCode).toBe(403);
    const approve = await app.inject({ method: 'POST', url: `/api/users/${user.id}/approve`, headers: { authorization: `Bearer ${adminToken}` }, payload: { status: 'active' } });
    expect(approve.statusCode).toBe(200);
    expect(getUserByEmail(db, 'u@b.co')!.status).toBe('active');
    const role = await app.inject({ method: 'POST', url: `/api/users/${user.id}/role`, headers: { authorization: `Bearer ${adminToken}` }, payload: { role: 'admin' } });
    expect(role.statusCode).toBe(200);
    expect(getUserByEmail(db, 'u@b.co')!.role).toBe('admin');
    const reset = await app.inject({ method: 'POST', url: `/api/users/${user.id}/reset-password`, headers: { authorization: `Bearer ${adminToken}` }, payload: { password: 'resetpass1' } });
    expect(reset.statusCode).toBe(204);
    expect((await login('u@b.co', 'resetpass1')).statusCode).toBe(200);
    expect(admin.id).toBeGreaterThan(0);
  });

  it('email 维度限速：同邮箱 1 分钟内第 6 次登录 429', async () => {
    await reg('a@b.co');
    const u = getUserByEmail(db, 'a@b.co')!;
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(u.id);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await login('a@b.co')).statusCode);
    expect(codes[5]).toBe(429);
    expect(codes.slice(0, 5).every((c) => c === 200)).toBe(true);
  });

  it('审计日志覆盖 register/login/logout', async () => {
    await reg('a@b.co');
    const u = getUserByEmail(db, 'a@b.co')!;
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(u.id);
    const token = (await login('a@b.co')).json().token;
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${token}` } });
    const logs = db.prepare('SELECT action FROM audit_logs WHERE actor_id = ? ORDER BY id').all(u.id) as { action: string }[];
    expect(logs.map((l) => l.action)).toEqual(['register', 'login', 'logout']);
  });

  it('错误 envelope：不泄露堆栈；无效 body 400', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'not-email' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBeTruthy();
    expect(JSON.stringify(bad.json())).not.toContain('at ');
    expect(JSON.stringify(bad.json())).not.toContain('stack');
  });
});
