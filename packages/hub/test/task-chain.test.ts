/**
 * 任务链条（前置任务追溯）：GET /api/tasks/:publicId 返回 chain——followup_of 谱系全量视图
 * （祖先 → 当前任务 → 后代，含分支 fan-out），节点为最小导航 DTO
 * （public_id/title/status/created_at/followup_of=源任务 public 编号，链头为 null）。
 * 不变量：IDOR 归属（非属主 404；跨用户 followup_of 不泄入链条）；环引用守卫（visited + 上限，防死循环）；
 * 语义边界：chain 只追踪接续谱系（followup_of），重派引用（parent_source）不入链。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createProject, createTask, createUser, openDatabase, type HubDb } from '../src/db/index.js';

const SECRET = 'chain-secret-chain-secret-chain-1';
let hub: HubDb;
let app: FastifyInstance;
let dataDir: string;
let dbDir: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-chain-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chain-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(dbDir, { recursive: true, force: true });
});

async function login(email: string, password = 'longenough1'): Promise<string> {
  if (!hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    hub.db
      .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
      .run(email, hashPassword(password), 'n', 'user', 'active');
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function seedUser(email: string): { userId: number; projectId: number } {
  const existing = hub.db.prepare('SELECT * FROM users WHERE email = ?').get(email) as { id: number } | undefined;
  const user =
    existing ??
    createUser(hub.db, { email, password_hash: hashPassword('longenough1'), name: 'n', role: 'user', status: 'active' });
  const project = createProject(hub.db, { user_id: user.id, name: `p-${email}`, repo_path: '/w', base_branch: 'm' });
  return { userId: user.id, projectId: project.id };
}

function seedTask(userId: number, projectId: number, title: string, status: string): { id: number; public_id: string } {
  const t = createTask(hub.db, {
    user_id: userId,
    project_id: projectId,
    title,
    description: null,
    priority: 'medium',
    permission_mode: null,
    timeout_s: null,
    max_budget_usd: null,
    auto_commit_push: 0,
    followup_of: null,
    parent_source: null,
  });
  hub.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, t.id);
  return { id: t.id, public_id: t.public_id };
}

/** 接接续链（仿服务层语义：followup_of 列存源任务内部 id） */
function linkFollowup(childId: number, sourceId: number): void {
  hub.db.prepare('UPDATE tasks SET followup_of = ? WHERE id = ?').run(sourceId, childId);
}

interface ChainNode {
  public_id: string;
  title: string;
  status: string;
  created_at: string;
  followup_of: string | null;
}

async function detailOf(token: string, publicId: string): Promise<{ chain: ChainNode[] }> {
  const res = await app.inject({ method: 'GET', url: `/api/tasks/${publicId}`, headers: auth(token) });
  expect(res.statusCode).toBe(200);
  return res.json() as { chain: ChainNode[] };
}

describe('任务链条：GET /api/tasks/:publicId → chain', () => {
  it('线性接续链：任一节点的详情都返回全链（祖先→当前→后代），节点带源任务 public 编号', async () => {
    const tok = await login('chain-lin@b.co');
    const s = seedUser('chain-lin@b.co');
    const a = seedTask(s.userId, s.projectId, '源任务', 'done');
    const b = seedTask(s.userId, s.projectId, '接续 B', 'running');
    const c = seedTask(s.userId, s.projectId, '接续 C', 'pending');
    linkFollowup(b.id, a.id);
    linkFollowup(c.id, b.id);

    for (const pid of [a.public_id, b.public_id, c.public_id]) {
      const { chain } = await detailOf(tok, pid);
      expect(chain.map((n) => n.public_id), `view ${pid}`).toEqual([a.public_id, b.public_id, c.public_id]);
    }

    const { chain } = await detailOf(tok, c.public_id);
    expect(chain[0]).toMatchObject({ public_id: a.public_id, title: '源任务', status: 'done', followup_of: null });
    expect(chain[1]).toMatchObject({ public_id: b.public_id, title: '接续 B', status: 'running', followup_of: a.public_id });
    expect(chain[2]).toMatchObject({ public_id: c.public_id, title: '接续 C', status: 'pending', followup_of: b.public_id });
    for (const n of chain) expect(typeof n.created_at).toBe('string');
  });

  it('无谱系任务 → chain 仅含自身（链头 followup_of=null）', async () => {
    const tok = await login('chain-alone@b.co');
    const s = seedUser('chain-alone@b.co');
    const solo = seedTask(s.userId, s.projectId, '孤立任务', 'pending');
    const { chain } = await detailOf(tok, solo.public_id);
    expect(chain).toHaveLength(1);
    expect(chain[0]).toMatchObject({ public_id: solo.public_id, title: '孤立任务', followup_of: null });
  });

  it('分支 fan-out：同源多接续都在链中，各带自己的源编号', async () => {
    const tok = await login('chain-branch@b.co');
    const s = seedUser('chain-branch@b.co');
    const a = seedTask(s.userId, s.projectId, '源任务', 'done');
    const b = seedTask(s.userId, s.projectId, '接续 B', 'done');
    const c = seedTask(s.userId, s.projectId, '接续 C', 'failed');
    linkFollowup(b.id, a.id);
    linkFollowup(c.id, a.id);

    const { chain } = await detailOf(tok, a.public_id);
    expect(chain.map((n) => n.public_id).sort()).toEqual([a.public_id, b.public_id, c.public_id].sort());
    expect(chain.find((n) => n.public_id === b.public_id)?.followup_of).toBe(a.public_id);
    expect(chain.find((n) => n.public_id === c.public_id)?.followup_of).toBe(a.public_id);
  });

  it('IDOR：非属主 404；跨用户 followup_of（直写库的非法引用）不泄入链条', async () => {
    const tok1 = await login('chain-u1@b.co');
    const s1 = seedUser('chain-u1@b.co');
    const foreign = seedTask(s1.userId, s1.projectId, '他人任务', 'done');

    const tok2 = await login('chain-u2@b.co');
    const s2 = seedUser('chain-u2@b.co');
    const own = seedTask(s2.userId, s2.projectId, '自己的任务', 'pending');
    linkFollowup(own.id, foreign.id); // 非法跨用户引用（绕过服务层直写）

    const res = await app.inject({ method: 'GET', url: `/api/tasks/${foreign.public_id}`, headers: auth(tok2) });
    expect(res.statusCode).toBe(404);

    const { chain } = await detailOf(tok2, own.public_id);
    expect(chain.map((n) => n.public_id)).toEqual([own.public_id]);
    expect(chain[0].followup_of).toBeNull(); // 跨用户源不可解析 → 视为链头，不泄漏他人编号
    expect(tok1).toBeTruthy();
  });

  it('环引用守卫（API 不可构造，防御直写）：链条有限且节点不重复', async () => {
    const tok = await login('chain-cycle@b.co');
    const s = seedUser('chain-cycle@b.co');
    const a = seedTask(s.userId, s.projectId, '环 A', 'done');
    const b = seedTask(s.userId, s.projectId, '环 B', 'done');
    linkFollowup(b.id, a.id);
    linkFollowup(a.id, b.id); // 人为造环

    const { chain } = await detailOf(tok, a.public_id);
    const ids = chain.map((n) => n.public_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual([a.public_id, b.public_id].sort());
  });

  it('已归档前驱仍在链中（归档不影响谱系追溯）', async () => {
    const tok = await login('chain-arch@b.co');
    const s = seedUser('chain-arch@b.co');
    const a = seedTask(s.userId, s.projectId, '源任务', 'done');
    const c = seedTask(s.userId, s.projectId, '接续 C', 'pending');
    linkFollowup(c.id, a.id);

    const arc = await app.inject({ method: 'POST', url: `/api/tasks/${a.public_id}/archive`, headers: auth(tok) });
    expect(arc.statusCode).toBe(200);

    const { chain } = await detailOf(tok, c.public_id);
    expect(chain.map((n) => n.public_id)).toEqual([a.public_id, c.public_id]);
  });

  it('语义边界：重派引用（parent_source）不入接续链', async () => {
    const tok = await login('chain-redisp@b.co');
    const s = seedUser('chain-redisp@b.co');
    const old = seedTask(s.userId, s.projectId, '被重派任务', 'interrupted');
    const fresh = seedTask(s.userId, s.projectId, '重派新任务', 'pending');
    hub.db.prepare('UPDATE tasks SET parent_source = ? WHERE id = ?').run(old.id, fresh.id);

    const { chain } = await detailOf(tok, old.public_id);
    expect(chain.map((n) => n.public_id)).toEqual([old.public_id]);
    const { chain: freshChain } = await detailOf(tok, fresh.public_id);
    expect(freshChain.map((n) => n.public_id)).toEqual([fresh.public_id]);
  });
});