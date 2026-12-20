/**
 * PATCH /api/agents/:id 编辑端点：属主可改 name/project_id/description/location/max_concurrency；
 * 非属主 404；非法值 400；空 body 400；响应与列表一致不泄露 token_hash/token_enc；留审计 agent_update。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx } from './third-party/helpers.js';

let ctx: Ctx;
let ownerToken: string;
let otherToken: string;
let agentId: number;
let projectId: number;

beforeAll(async () => {
  ctx = await startCtx('agent-update');
  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'owner@au.test', password: 'longenough1', name: 'owner' },
  });
  ownerToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@au.test', password: 'longenough1' } })
  ).json().token as string;
  const projRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { name: 'proj', repo_path: '/tmp/proj', base_branch: 'main' },
  });
  projectId = (projRes.json().project as { id: number }).id;
  const agentRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { name: 'ag', project_id: projectId },
  });
  agentId = (agentRes.json().agent as { id: number }).id;

  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'other@au.test', password: 'longenough1', name: 'other' },
  });
  await ctx.app.inject({
    method: 'POST',
    url: `/api/users/${(ctx.db.prepare("SELECT id FROM users WHERE email='other@au.test'").get() as { id: number }).id}/approve`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { status: 'active' },
  });
  otherToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'other@au.test', password: 'longenough1' } })
  ).json().token as string;
});

afterAll(async () => {
  await stopCtx(ctx);
});

const patch = (token: string, body: unknown) =>
  ctx.app.inject({ method: 'PATCH', url: `/api/agents/${agentId}`, headers: { authorization: `Bearer ${token}` }, payload: body });

describe('PATCH /api/agents/:id', () => {
  it('属主编辑 name/max_concurrency → 200 回显新值，不泄露 token_hash/token_enc，留审计', async () => {
    const r = await patch(ownerToken, { name: 'renamed', max_concurrency: 3 });
    expect(r.statusCode).toBe(200);
    const agent = r.json().agent as Record<string, unknown>;
    expect(agent.name).toBe('renamed');
    expect(agent.max_concurrency).toBe(3);
    expect(Object.keys(agent)).not.toContain('token_hash');
    expect(Object.keys(agent)).not.toContain('token_enc');
    const row = ctx.db.prepare('SELECT name, max_concurrency FROM agents WHERE id = ?').get(agentId) as {
      name: string;
      max_concurrency: number;
    };
    expect(row).toMatchObject({ name: 'renamed', max_concurrency: 3 });
    const audit = ctx.db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='agent_update' AND target = ?")
      .get(String(agentId)) as { n: number };
    expect(audit.n).toBe(1);
  });

  it('max_concurrency 超协议上限（9）→ 400；空 body → 400', async () => {
    expect((await patch(ownerToken, { max_concurrency: 9 })).statusCode).toBe(400);
    expect((await patch(ownerToken, {})).statusCode).toBe(400);
  });

  it('非属主 → 404 且不改库', async () => {
    expect((await patch(otherToken, { name: 'hacked' })).statusCode).toBe(404);
    const row = ctx.db.prepare('SELECT name FROM agents WHERE id = ?').get(agentId) as { name: string };
    expect(row.name).toBe('renamed');
  });

  it('改挂到他人项目 → 404（项目属主校验）', async () => {
    const otherProj = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { authorization: `Bearer ${otherToken}` },
        payload: { name: 'proj2', repo_path: '/tmp/proj2', base_branch: 'main' },
      })
    ).json().project as { id: number };
    const r = await patch(ownerToken, { project_id: otherProj.id });
    expect(r.statusCode).toBe(404);
  });
});