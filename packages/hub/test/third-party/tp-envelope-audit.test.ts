/**
 * 第三方验收 H：生产错误 envelope + 审计日志全动作（architecture §6 审计日志/生产 envelope；
 * PRD F1 audit_logs 覆盖 auth+admin+key 操作；F9 生产 error handler 统一 envelope 不回显堆栈/SQL；
 * security S-M6/S-M7/L1）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './helpers.js';
import { authHeader, loginToken, mkProject, mkUser, startCtx, stopCtx } from './helpers.js';
import { insertArtifact } from '../../src/db/index.js';

let ctx: Ctx;
let id: number;
let tok: string;
let adminId: number;
let adminTok: string;

beforeAll(async () => {
  ctx = await startCtx('envelope');
  id = mkUser(ctx.db, 'env-a@tp.test').id;
  adminId = mkUser(ctx.db, 'env-admin@tp.test', 'admin').id;
  adminTok = await loginToken(ctx.app, 'env-admin@tp.test');
  tok = await loginToken(ctx.app, 'env-a@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

const H = () => authHeader(tok);

describe('H1 生产错误 envelope（PRD F9 / security S-M7：不回显堆栈/SQL）', () => {
  it('500：内部错误（存储文件缺失）→ {error:"internal_error"}，无堆栈/ENOENT/SQL', async () => {
    const proj = mkProject(ctx.db, id, '/home/env/proj');
    const task = (await ctx.app.inject({ method: 'POST', url: '/api/tasks', headers: H(), payload: { project_id: proj.id, title: 'env-500' } })).json().task;
    const art = insertArtifact(ctx.db, {
      task_id: task.id,
      user_id: id,
      filename: 'ghost.png',
      title: null,
      kind: 'screenshot',
      mime_type: 'image/png',
      size: 4,
      storage_path: `artifacts/${id}/${task.public_id}/does-not-exist.png`,
      sha256: 'b'.repeat(64),
    });
    const r = await ctx.app.inject({ method: 'GET', url: `/api/artifacts/${art.id}`, headers: H() });
    expect(r.statusCode).toBe(500);
    const body = JSON.stringify(r.json());
    expect(r.json()).toEqual({ error: 'internal_error' });
    for (const leak of ['stack', 'ENOENT', 'no such file', 'SELECT', 'sqlite', 'at Object', 'at async']) {
      expect(body.toLowerCase(), `leak: ${leak}`).not.toContain(leak.toLowerCase());
    }
  });

  it('400：无效 body → 含 error 字段（envelope 统一）', async () => {
    const r = await ctx.app.inject({ method: 'POST', url: '/api/projects', headers: H(), payload: { name: '' } });
    expect(r.statusCode).toBe(400);
    expect(typeof r.json().error).toBe('string');
    expect(r.json().error.length).toBeGreaterThan(0);
  });

  it('401/403/404 亦为 envelope（含 error 字段）', async () => {
    const r401 = await ctx.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(r401.json().error).toBeTruthy();
    const r403 = await ctx.app.inject({ method: 'GET', url: '/api/audit-logs', headers: H() });
    expect(r403.statusCode).toBe(403);
    expect(r403.json().error).toBeTruthy();
    const r404 = await ctx.app.inject({ method: 'GET', url: '/api/tasks/T-99999999', headers: H() });
    expect(r404.statusCode).toBe(404);
    expect(r404.json().error).toBeTruthy();
  });
});

describe('H2 审计日志全动作覆盖（PRD F1：auth+admin+key 操作）', () => {
  it('register/login/logout/password_change/user_approve/user_role/user_reset_password/agent_create/agent_delete 全落 audit_logs', async () => {
    const { app, db } = ctx;
    const actions = (actorId: number): string[] =>
      (db.prepare('SELECT action FROM audit_logs WHERE actor_id = ? ORDER BY id').all(actorId) as Array<{ action: string }>).map((r) => r.action);

    // register（新用户 U2，actor=新用户）
    const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'env-u2@tp.test', password: 'longenough1', name: 'u2' } });
    expect(reg.statusCode).toBe(201);
    const u2 = db.prepare("SELECT id FROM users WHERE email='env-u2@tp.test'").get() as { id: number };

    // login（U）
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'env-a@tp.test', password: 'longenough1' } })).statusCode).toBe(200);

    // agent_create / agent_delete（key 操作）
    const proj = mkProject(db, id, '/home/env/audit');
    const created = await app.inject({ method: 'POST', url: '/api/agents', headers: H(), payload: { name: 'audit-ag', project_id: proj.id } });
    expect(created.statusCode).toBe(201);
    const agentId = created.json().agent.id as number;
    expect((await app.inject({ method: 'DELETE', url: `/api/agents/${agentId}`, headers: H() })).statusCode).toBe(204);

    // admin：approve / role / reset-password
    expect((await app.inject({ method: 'POST', url: `/api/users/${u2.id}/approve`, headers: authHeader(adminTok), payload: { status: 'active' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/users/${u2.id}/role`, headers: authHeader(adminTok), payload: { role: 'user' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/users/${u2.id}/reset-password`, headers: authHeader(adminTok), payload: { password: 'resetpass-1' } })).statusCode).toBe(204);

    // U2 password_change（自助改密，用重置后密码；新密码须 ≥10 字符）
    const u2tok = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'env-u2@tp.test', password: 'resetpass-1' } })).json().token as string;
    expect((await app.inject({ method: 'POST', url: '/api/auth/password', headers: authHeader(u2tok), payload: { old_password: 'resetpass-1', new_password: 'changed-pass-1' } })).statusCode).toBe(204);

    // logout（U，最后）
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: H() })).statusCode).toBe(204);

    const uActions = actions(id);
    for (const a of ['login', 'agent_create', 'agent_delete', 'logout']) {
      expect(uActions, `actor=U actions`).toContain(a);
    }
    const u2Actions = actions(u2.id);
    for (const a of ['register', 'password_change']) {
      expect(u2Actions, `actor=U2 actions`).toContain(a);
    }
    const adminActions = actions(adminId);
    for (const a of ['user_approve', 'user_role', 'user_reset_password']) {
      expect(adminActions, `actor=admin actions`).toContain(a);
    }
    // ip 落库（非空）
    const withIp = (db.prepare('SELECT COUNT(*) AS n FROM audit_logs WHERE ip IS NULL OR ip = ?').get('') as { n: number }).n;
    expect(withIp).toBe(0);
  }, 20000);

  it('admin 端点：audit-logs 仅 admin 可读；非 admin 403', async () => {
    // 上一用例末尾 U 已 logout（token_version 吊销）→ 重新登录取有效 token
    const freshTok = await loginToken(ctx.app, 'env-a@tp.test');
    expect((await ctx.app.inject({ method: 'GET', url: '/api/audit-logs', headers: authHeader(adminTok) })).statusCode).toBe(200);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/audit-logs', headers: authHeader(freshTok) })).statusCode).toBe(403);
  });
});