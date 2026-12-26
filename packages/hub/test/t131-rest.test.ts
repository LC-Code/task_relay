/**
 * T-131 REST 扩展：项目远程地址清单（create/patch/凭据拒收）、Agent 本地路径
 * （Web 覆盖 PATCH + config 自报 POST /api/agent/repo-path）、project-config remotes 键、
 * 手动重 clone 端点（离线/清单缺/workdir 缺 409 分支 + 在线 repo_sync 帧下行）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket as WSClient } from 'ws';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx, mkUser, loginToken, agentHello, once } from './third-party/helpers.js';

let ctx: Ctx;
let token: string;
let userId: number;

beforeAll(async () => {
  ctx = await startCtx('t131-rest');
  const u = mkUser(ctx.db, 'owner@t131.test');
  userId = u.id;
  token = await loginToken(ctx.app, 'owner@t131.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

function mkProjectRow(repoPath: string, remotes?: string[]): number {
  const p = ctx.db
    .prepare(
      `INSERT INTO projects (user_id, name, repo_path, base_branch, remotes_json, color, description)
       VALUES (?, ?, ?, ?, ?, '#64748B', NULL)`,
    )
    .run(userId, `p-${Math.random().toString(36).slice(2, 8)}`, repoPath, 'main', remotes ? JSON.stringify(remotes) : null);
  return Number(p.lastInsertRowid);
}


describe('项目远程地址清单 REST', () => {
  it('创建项目携带 remotes → 201 响应 remotes 数组 + 列落库', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        name: 'with-remotes',
        base_branch: 'main',
        remotes: ['git@github.com:LC-Code/task_relay.git', 'https://gitee.com/mirror/tr.git'],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json().project as { id: number; repo_path: string; remotes: string[] };
    expect(body.repo_path).toBe('');
    expect(body.remotes).toEqual(['git@github.com:LC-Code/task_relay.git', 'https://gitee.com/mirror/tr.git']);
    const row = ctx.db.prepare('SELECT remotes_json FROM projects WHERE id = ?').get(body.id) as { remotes_json: string };
    expect(JSON.parse(row.remotes_json)).toHaveLength(2);
  });

  it('凭据形态远程地址（scheme://user:pass@）→ 400 拒收', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'cred', base_branch: 'main', remotes: ['https://user:pass@github.com/a/b.git'] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('PATCH remotes 整体覆盖与清空（null → 空数组）', async () => {
    const id = mkProjectRow('/home/u/proj', ['git@github.com:a/b.git']);
    const up = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { remotes: ['https://github.com/a/b.git'] },
    });
    expect(up.statusCode).toBe(200);
    expect((up.json().project as { remotes: string[] }).remotes).toEqual(['https://github.com/a/b.git']);
    const clear = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { remotes: null },
    });
    expect((clear.json().project as { remotes: string[] }).remotes).toEqual([]);
  });

  it('PATCH repo_path null = 清除回退缺省（列写空串）', async () => {
    const id = mkProjectRow('/home/u/proj');
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { repo_path: null },
    });
    expect(res.statusCode).toBe(200);
    const row = ctx.db.prepare('SELECT repo_path FROM projects WHERE id = ?').get(id) as { repo_path: string };
    expect(row.repo_path).toBe('');
  });
});

describe('Agent 本地路径 REST', () => {
  it('config 自报 POST /api/agent/repo-path → repo_path_self + warnings 落库', async () => {
    const id = mkProjectRow('/home/u/proj');
    const created = (await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'machine-a', project_id: id },
    })).json() as { agent: { id: number }; token: string };
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/agent/repo-path',
      headers: { 'x-agent-key': `Bearer ${created.token}` },
      payload: { repo_path: '/home/u/proj', warnings: ['git remote 与项目远程清单不匹配：/home/u/proj'] },
    });
    expect(res.statusCode).toBe(200);
    const row = ctx.db.prepare('SELECT repo_path_self, repo_path_warnings FROM agents WHERE id = ?').get(created.agent.id) as {
      repo_path_self: string;
      repo_path_warnings: string;
    };
    expect(row.repo_path_self).toBe('/home/u/proj');
    expect(JSON.parse(row.repo_path_warnings)).toHaveLength(1);
  });

  it('自报无 key → 401；非法 body → 400', async () => {
    const noKey = await ctx.app.inject({ method: 'POST', url: '/api/agent/repo-path', payload: { repo_path: '/x' } });
    expect(noKey.statusCode).toBe(401);
    const id = mkProjectRow('/home/u/proj');
    const created = (await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'machine-b', project_id: id },
    })).json() as { token: string };
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/agent/repo-path',
      headers: { 'x-agent-key': `Bearer ${created.token}` },
      payload: { repo_path: '' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('Web 覆盖 PATCH agents repo_path；null 清除覆盖', async () => {
    const id = mkProjectRow('/home/u/proj');
    const created = (await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'machine-c', project_id: id },
    })).json() as { agent: { id: number }; token: string };
    const agentId = created.agent.id;
    const up = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/agents/${agentId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { repo_path: '/web/override' },
    });
    expect(up.statusCode).toBe(200);
    expect((up.json().agent as { repo_path: string | null }).repo_path).toBe('/web/override');
    const clear = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/agents/${agentId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { repo_path: null },
    });
    expect((clear.json().agent as { repo_path: string | null }).repo_path).toBeNull();
  });

  it('GET /api/agent/project-config 携带 remotes 键（agent clone 回退序源）', async () => {
    const id = mkProjectRow('/home/u/proj', ['git@github.com:a/b.git']);
    const created = (await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'machine-d', project_id: id },
    })).json() as { token: string };
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/agent/project-config',
      headers: { 'x-agent-key': `Bearer ${created.token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { merge_branch: string; remotes: string[] };
    expect(body.merge_branch).toBe('main');
    expect(body.remotes).toEqual(['git@github.com:a/b.git']);
  });
});

describe('POST /api/agents/:id/reclone', () => {
  it('离线 → 409 agent_offline', async () => {
    const id = mkProjectRow('/home/u/proj', ['git@github.com:a/b.git']);
    const created = (await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'machine-off', project_id: id },
    })).json() as { agent: { id: number }; token: string };
    const agentId = created.agent.id;
    const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${agentId}/reclone`, headers: { authorization: `Bearer ${token}` }, payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('agent_offline');
  });

  it('在线但远程清单未登记 → 409 remotes_not_configured；workdir 三级链皆缺 → 409 workdir_not_configured', async () => {
    // 清单缺分支：项目无 remotes（repo_path 有值保证 workdir 链不挡前置序）
    const idNoRemotes = mkProjectRow('/home/u/proj');
    const noRem = (await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'machine-norem', project_id: idNoRemotes },
    })).json() as { agent: { id: number }; token: string };
    let ws: WSClient | null = null;
    try {
      ws = await agentHello(ctx.port, noRem.token, { project_id: idNoRemotes });
      const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${noRem.agent.id}/reclone`, headers: { authorization: `Bearer ${token}` }, payload: {} });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('remotes_not_configured');
    } finally {
      ws?.close();
    }
    // workdir 缺分支：有 remotes 但三级链皆缺（repo_path='' 且 agent 未自报/覆盖）
    const idNoWorkdir = mkProjectRow('', ['git@github.com:a/b.git']);
    const noWd = (await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'machine-nowd', project_id: idNoWorkdir },
    })).json() as { agent: { id: number }; token: string };
    let ws2: WSClient | null = null;
    try {
      ws2 = await agentHello(ctx.port, noWd.token, { project_id: idNoWorkdir });
      const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${noWd.agent.id}/reclone`, headers: { authorization: `Bearer ${token}` }, payload: {} });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('workdir_not_configured');
    } finally {
      ws2?.close();
    }
  });

  it('在线 agent → 200 且 repo_sync 帧下行（workdir 三级链解析值 + 清单）', async () => {
    const id = mkProjectRow('/home/u/proj', ['git@github.com:a/b.git', 'https://gitee.com/a/b.git']);
    const created = (await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'machine-online', project_id: id },
    })).json() as { agent: { id: number }; token: string };
    const agentRow = created.agent;
    let ws: WSClient | null = null;
    try {
      ws = await agentHello(ctx.port, created.token, { project_id: id });
      const received = once(ws, (m) => m.type === 'repo_sync', 'repo_sync');
      const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${agentRow.id}/reclone`, headers: { authorization: `Bearer ${token}` }, payload: {} });
      expect(res.statusCode).toBe(200);
      const frame = (await received) as { type: string; workdir: string; remotes: string[] };
      expect(frame.workdir).toBe('/home/u/proj');
      expect(frame.remotes).toEqual(['git@github.com:a/b.git', 'https://gitee.com/a/b.git']);
    } finally {
      ws?.close();
    }
  });
});