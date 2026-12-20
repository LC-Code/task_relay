/**
 * Agent Key 可恢复存储（用户决策：接入命令自动带入 Key）：
 * AES-256-GCM 加密落库（token_enc，密钥派生自 HUB_JWT_SECRET），认证仍走 token_hash；
 * GET /api/agents/:id/token 仅属主可取回明文（审计 agent_token_reveal）；
 * 列表/创建响应不得泄露 token_enc/token_hash；旧行（无 enc）→ 409 token_not_recoverable；
 * 存量库迁移：openDatabase 幂等补列。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx } from './third-party/helpers.js';
import { openDatabase } from '../src/db/index.js';

let ctx: Ctx;
let ownerToken: string;
let otherToken: string;
let agentId: number;
let firstToken: string;

beforeAll(async () => {
  ctx = await startCtx('token-reveal');
  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'owner@tr.test', password: 'longenough1', name: 'owner' },
  });
  ownerToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@tr.test', password: 'longenough1' } })
  ).json().token as string;

  const proj = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { name: 'proj', repo_path: '/tmp/proj', base_branch: 'main' },
  });
  const projectId = (proj.json().project as { id: number }).id;

  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { name: 'ag', project_id: projectId },
  });
  firstToken = created.json().token as string;
  agentId = (created.json().agent as { id: number }).id;

  await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'other@tr.test', password: 'longenough1', name: 'other' },
  });
  await ctx.app.inject({
    method: 'POST',
    url: `/api/users/${(ctx.db.prepare("SELECT id FROM users WHERE email='other@tr.test'").get() as { id: number }).id}/approve`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { status: 'active' },
  });
  otherToken = (
    await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'other@tr.test', password: 'longenough1' } })
  ).json().token as string;
});

afterAll(async () => {
  await stopCtx(ctx);
});

describe('Agent Key 可恢复存储', () => {
  it('创建即加密落库（token_enc 非空，token_hash 保持哈希形态）', () => {
    const row = ctx.db.prepare('SELECT token_hash, token_enc FROM agents WHERE id = ?').get(agentId) as {
      token_hash: string;
      token_enc: string | null;
    };
    expect(row.token_hash).toHaveLength(64);
    expect(row.token_enc).toBeTruthy();
    expect(row.token_enc).not.toContain(firstToken);
  });

  it('属主取回明文 == 创建时一次性返回的 token', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: `/api/agents/${agentId}/token`, headers: { authorization: `Bearer ${ownerToken}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json().token).toBe(firstToken);
    const audit = ctx.db
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='agent_token_reveal' AND target = ?")
      .get(String(agentId)) as { n: number };
    expect(audit.n).toBe(1);
  });

  it('非属主 → 404；无 token → 401', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: `/api/agents/${agentId}/token`, headers: { authorization: `Bearer ${otherToken}` } });
    expect(r.statusCode).toBe(404);
    const anon = await ctx.app.inject({ method: 'GET', url: `/api/agents/${agentId}/token` });
    expect(anon.statusCode).toBe(401);
  });

  it('重置后取回新 token；列表不泄露 token_enc/token_hash', async () => {
    const reset = await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${agentId}/reset-key`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    const secondToken = reset.json().token as string;
    expect(secondToken).not.toBe(firstToken);
    const got = await ctx.app.inject({
      method: 'GET',
      url: `/api/agents/${agentId}/token`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(got.json().token).toBe(secondToken);

    const list = await ctx.app.inject({ method: 'GET', url: '/api/agents', headers: { authorization: `Bearer ${ownerToken}` } });
    const row = (list.json().agents as Array<Record<string, unknown>>)[0];
    expect(Object.keys(row)).not.toContain('token_enc');
    expect(Object.keys(row)).not.toContain('token_hash');
  });

  it('旧行无 token_enc → 409 token_not_recoverable', async () => {
    ctx.db.prepare('UPDATE agents SET token_enc = NULL WHERE id = ?').run(agentId);
    const r = await ctx.app.inject({ method: 'GET', url: `/api/agents/${agentId}/token`, headers: { authorization: `Bearer ${ownerToken}` } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('token_not_recoverable');
  });
});

describe('存量库迁移', () => {
  it('openDatabase 对无 token_enc 列的旧 agents 表幂等补列', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-migrate-'));
    try {
      const dbPath = join(dir, 'old.sqlite');
      const raw = new Database(dbPath);
      raw.exec(
        `CREATE TABLE agents (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          project_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          key_mask TEXT NOT NULL
        );`,
      );
      raw.close();
      const hub = openDatabase(dbPath);
      const cols = (hub.db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toContain('token_enc');
      // 再开一次：幂等不报错
      hub.db.close();
      const hub2 = openDatabase(dbPath);
      expect(hub2.db.prepare('PRAGMA table_info(agents)').all().length).toBeGreaterThan(0);
      hub2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});