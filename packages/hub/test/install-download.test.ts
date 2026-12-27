/**
 * 安装产物分发端点（agent 接入下发链路）：GET /install.mjs、/install/manager-install.sh 与 /install/agent-src.tgz。
 * 鉴权：agent token（tr_xxx）Bearer——脚本/源码仅对持有效 Key 的目标机开放；
 * 无 token / 无效 token → 401；INSTALLER_DIR 指向 fixture 目录。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx } from './third-party/helpers.js';

let ctx: Ctx;
let dir: string;
let agentToken: string;
let userToken: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tr-install-'));
  mkdirSync(join(dir, 'systemd'), { recursive: true });
  writeFileSync(join(dir, 'agent-install.mjs'), '// usage: agent-install.mjs --hub URL --token tr_x\n');
  writeFileSync(join(dir, 'systemd', 'taskrelay-agent.service'), '[Unit]\nDescription=@USER@\n');
  writeFileSync(join(dir, 'agent-src.tgz'), Buffer.from('fake-gzip-body'));
  writeFileSync(join(dir, 'manager-install.sh'), '#!/usr/bin/env bash\n# manager-install.sh --hub URL --keys label=tr_x\n');
  process.env.INSTALLER_DIR = dir;

  ctx = await startCtx('install');
  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'owner@in.test', password: 'longenough1', name: 'owner' },
  });
  userToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@in.test', password: 'longenough1' } })
  ).json().token as string;
  const proj = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { authorization: `Bearer ${userToken}` },
    payload: { name: 'proj', repo_path: '/tmp/proj', base_branch: 'main' },
  });
  const projectId = (proj.json().project as { id: number }).id;
  agentToken = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${userToken}` },
      payload: { name: 'ag', project_id: projectId },
    })
  ).json().token as string;
});

afterAll(async () => {
  delete process.env.INSTALLER_DIR;
  await stopCtx(ctx);
  rmSync(dir, { recursive: true, force: true });
});

describe('install 分发端点', () => {
  it('无 token → 401', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/install.mjs' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'GET', url: '/install/agent-src.tgz' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'GET', url: '/install/manager-install.sh' })).statusCode).toBe(401);
  });

  it('用户 JWT 不能下载（仅 agent token）→ 401', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/install.mjs', headers: { authorization: `Bearer ${userToken}` } });
    expect(r.statusCode).toBe(401);
    const m = await ctx.app.inject({ method: 'GET', url: '/install/manager-install.sh', headers: { authorization: `Bearer ${userToken}` } });
    expect(m.statusCode).toBe(401);
  });

  it('无效 agent token → 401', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/install.mjs', headers: { authorization: 'Bearer tr_not_a_real_token' } });
    expect(r.statusCode).toBe(401);
    const m = await ctx.app.inject({
      method: 'GET',
      url: '/install/manager-install.sh',
      headers: { authorization: 'Bearer tr_not_a_real_token' },
    });
    expect(m.statusCode).toBe(401);
  });

  it('有效 agent token → /install.mjs 返回安装器内容', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/install.mjs', headers: { authorization: `Bearer ${agentToken}` } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/javascript');
    expect(r.body).toContain('agent-install.mjs --hub');
  });

  it('有效 agent token → /install/manager-install.sh 返回 Manager 安装器内容', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/install/manager-install.sh',
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/x-shellscript');
    expect(r.body).toContain('manager-install.sh --hub');
  });

  it('有效 agent token → /install/agent-src.tgz 返回 gzip 产物', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/install/agent-src.tgz', headers: { authorization: `Bearer ${agentToken}` } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('application/gzip');
    expect(r.rawPayload.toString()).toBe('fake-gzip-body');
  });
});