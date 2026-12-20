/**
 * 安装配置中枢化：PUT /api/agents/:id/install-config（用户 JWT 属主）写 workdir/permission_mode（明文列）
 * 与 env/settings（AES-256-GCM 加密 blob）；GET /api/agent/install-config（agent token）解密下发，
 * 安装器 src 模式据此生成 config/env/settings（用户/agent 不再手拼这些参数）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx } from './third-party/helpers.js';

let ctx: Ctx;
let ownerToken: string;
let otherToken: string;
let agentToken: string;
let agentId: number;

beforeAll(async () => {
  ctx = await startCtx('install-config');
  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'owner@ic.test', password: 'longenough1', name: 'owner' },
  });
  ownerToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@ic.test', password: 'longenough1' } })
  ).json().token as string;
  const proj = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { name: 'proj', repo_path: '/tmp/proj', base_branch: 'main' },
  });
  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { name: 'ag', project_id: (proj.json().project as { id: number }).id },
  });
  agentToken = created.json().token as string;
  agentId = (created.json().agent as { id: number }).id;

  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'other@ic.test', password: 'longenough1', name: 'other' },
  });
  await ctx.app.inject({
    method: 'POST',
    url: `/api/users/${(ctx.db.prepare("SELECT id FROM users WHERE email='other@ic.test'").get() as { id: number }).id}/approve`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { status: 'active' },
  });
  otherToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'other@ic.test', password: 'longenough1' } })
  ).json().token as string;
});

afterAll(async () => {
  await stopCtx(ctx);
});

describe('install-config 中枢化', () => {
  it('GET agent token → 初始态 project_id/workdir=null/permission_mode=bypass', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/agent/install-config', headers: { authorization: `Bearer ${agentToken}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ project_id: 1, workdir: null, permission_mode: 'bypass' });
  });

  it('无 token / 用户 JWT / 无效 agent token → 401', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/api/agent/install-config' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/agent/install-config', headers: { authorization: `Bearer ${ownerToken}` } })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/agent/install-config', headers: { authorization: 'Bearer tr_bogus' } })).statusCode).toBe(401);
  });

  it('PUT 属主写配置 → 204；库中密文不含 env 明文', async () => {
    const r = await ctx.app.inject({
      method: 'PUT',
      url: `/api/agents/${agentId}/install-config`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        workdir: '/srv/repos/proj',
        permission_mode: 'dontAsk',
        env: { ANTHROPIC_API_KEY: 'sk-secret-1' },
        settings: { model: 'qwen-max' },
      },
    });
    expect(r.statusCode).toBe(204);
    const row = ctx.db.prepare('SELECT workdir, permission_mode, install_config_enc FROM agents WHERE id = ?').get(agentId) as {
      workdir: string;
      permission_mode: string;
      install_config_enc: string;
    };
    expect(row.workdir).toBe('/srv/repos/proj');
    expect(row.permission_mode).toBe('dontAsk');
    expect(row.install_config_enc).not.toContain('sk-secret-1');
  });

  it('GET agent token → 解密下发 env/settings 且明文列生效', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/agent/install-config', headers: { authorization: `Bearer ${agentToken}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      workdir: '/srv/repos/proj',
      permission_mode: 'dontAsk',
      env: { ANTHROPIC_API_KEY: 'sk-secret-1' },
      settings: { model: 'qwen-max' },
    });
  });

  it('PUT 非属主 → 404；空 body → 400', async () => {
    const forbidden = await ctx.app.inject({
      method: 'PUT',
      url: `/api/agents/${agentId}/install-config`,
      headers: { authorization: `Bearer ${otherToken}` },
      payload: { workdir: '/x' },
    });
    expect(forbidden.statusCode).toBe(404);
    const empty = await ctx.app.inject({
      method: 'PUT',
      url: `/api/agents/${agentId}/install-config`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
  });
});