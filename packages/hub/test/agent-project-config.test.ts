/**
 * GET /api/agent/project-config（T-114 worktree 隔离）：assign 帧契约冻结（第三方审计
 * tp-reconcile-matrix E3 钉死键集）——项目级合入配置经本端点由 Agent 在 worktree 模式
 * （主仓锁被占）时拉取。merge_branch 下发有效值（merge_branch ?? base_branch，切点=落点
 * 单主干）；test_command 原样（null=跳过测试门）。X-Agent-Key 鉴权（401 unauthorized）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './third-party/helpers.js';
import { mkAgent, mkProject, mkUser, startCtx, stopCtx } from './third-party/helpers.js';

let ctx: Ctx;

beforeAll(async () => {
  ctx = await startCtx('agent-project-config');
});
afterAll(async () => {
  await stopCtx(ctx);
});

const agentKey = (token: string) => ({ 'x-agent-key': `Bearer ${token}` });

describe('GET /api/agent/project-config（T-114）', () => {
  it('项目配置 merge_branch/test_command → 下发有效值', async () => {
    const u = mkUser(ctx.db, 'apc-cfg@b.co');
    const p = mkProject(ctx.db, u.id, '/srv/apc1');
    ctx.db.prepare('UPDATE projects SET merge_branch = ?, test_command = ? WHERE id = ?').run('release', 'npm run test', p.id);
    const { token } = mkAgent(ctx.db, u.id, p.id);

    const r = await ctx.app.inject({ method: 'GET', url: '/api/agent/project-config', headers: agentKey(token) });

    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ merge_branch: 'release', test_command: 'npm run test', remotes: [] });
  });

  it('merge_branch 缺省 → 有效值回落 base_branch；test_command 缺省 → null', async () => {
    const u = mkUser(ctx.db, 'apc-bare@b.co');
    const p = mkProject(ctx.db, u.id, '/srv/apc2'); // base_branch='main'，无 merge/test 配置
    const { token } = mkAgent(ctx.db, u.id, p.id);

    const r = await ctx.app.inject({ method: 'GET', url: '/api/agent/project-config', headers: agentKey(token) });

    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ merge_branch: 'main', test_command: null, remotes: [] });
  });

  it('无/坏 agent token → 401（机器流量鉴权与用户通道分离）', async () => {
    const noAuth = await ctx.app.inject({ method: 'GET', url: '/api/agent/project-config' });
    expect(noAuth.statusCode).toBe(401);
    const badAuth = await ctx.app.inject({ method: 'GET', url: '/api/agent/project-config', headers: agentKey('not-a-real-token') });
    expect(badAuth.statusCode).toBe(401);
  });
});