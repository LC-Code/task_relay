/**
 * 项目编辑/删除端点（补齐 CRUD，替换「联系管理员」降级文案）：
 * PATCH /api/projects/:id 属主可改 name/repo_path/base_branch/color/description；
 * DELETE /api/projects/:id 属主且项目无引用（agents/tasks）才可删，被引用 → 409 project_in_use；
 * 非属主 404；响应留审计 project_update / project_delete。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx } from './third-party/helpers.js';

let ctx: Ctx;
let ownerToken: string;
let otherToken: string;
let projectId: number;

beforeAll(async () => {
  ctx = await startCtx('project-update');
  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'owner@pu.test', password: 'longenough1', name: 'owner' },
  });
  ownerToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@pu.test', password: 'longenough1' } })
  ).json().token as string;
  const projRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { name: 'proj', repo_path: '/tmp/proj', base_branch: 'main' },
  });
  projectId = (projRes.json().project as { id: number }).id;

  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'other@pu.test', password: 'longenough1', name: 'other' },
  });
  await ctx.app.inject({
    method: 'POST',
    url: `/api/users/${(ctx.db.prepare("SELECT id FROM users WHERE email='other@pu.test'").get() as { id: number }).id}/approve`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { status: 'active' },
  });
  otherToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'other@pu.test', password: 'longenough1' } })
  ).json().token as string;
});

afterAll(async () => {
  await stopCtx(ctx);
});

describe('PATCH /api/projects/:id', () => {
  it('属主编辑 → 200 回显新值并留审计', async () => {
    const r = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'renamed', base_branch: 'develop' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().project).toMatchObject({ name: 'renamed', base_branch: 'develop' });
    const audit = ctx.db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='project_update' AND target = ?")
      .get(String(projectId)) as { n: number };
    expect(audit.n).toBe(1);
  });

  it('空 body → 400；非属主 → 404 且不改库', async () => {
    const empty = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
    const forbidden = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: { authorization: `Bearer ${otherToken}` },
      payload: { name: 'hacked' },
    });
    expect(forbidden.statusCode).toBe(404);
    const row = ctx.db.prepare('SELECT name FROM projects WHERE id = ?').get(projectId) as { name: string };
    expect(row.name).toBe('renamed');
  });
});

describe('DELETE /api/projects/:id', () => {
  it('被 agent 引用 → 409 project_in_use', async () => {
    await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'ag', project_id: projectId },
    });
    const r = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/projects/${projectId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('project_in_use');
  });

  it('无引用项目删除成功（204）并留审计；重复删除 404', async () => {
    const clean = await ctx.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'clean', repo_path: '/tmp/clean', base_branch: 'main' },
    });
    const cleanId = (clean.json().project as { id: number }).id;
    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/projects/${cleanId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(del.statusCode).toBe(204);
    const audit = ctx.db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='project_delete' AND target = ?")
      .get(String(cleanId)) as { n: number };
    expect(audit.n).toBe(1);
    const again = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/projects/${cleanId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(again.statusCode).toBe(404);
  });
});