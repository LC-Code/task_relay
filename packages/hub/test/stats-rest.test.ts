/**
 * 统计 API 路由测试（T-110）：两级权限隔离——普通用户仅聚合自己的任务（scope 强制 mine、
 * 他人项目下钻 404 not_found 语义）；管理员全局（缺省）/mine 可切 + 任意项目下钻；
 * 查询参数校验与 DTO 契约（StatsOverviewResponseSchema）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { StatsOverviewResponseSchema } from '@taskrelay/shared';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDatabase, type HubDb } from '../src/db/index.js';

const SECRET = 'stats-secret-stats-secret-stats-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let dataDir: string;
let dbDir: string;

async function login(email: string, role: 'user' | 'admin' = 'user'): Promise<string> {
  hub.db
    .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
    .run(email, hashPassword('longenough1'), email.split('@')[0], role, 'active');
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'longenough1' } });
  expect(r.statusCode).toBe(200);
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function seedProject(id: number, userId: number, name: string): void {
  hub.db
    .prepare('INSERT INTO projects (id, user_id, name, repo_path, base_branch) VALUES (?, ?, ?, ?, ?)')
    .run(id, userId, name, `/w${id}`, 'main');
}

function seedTask(id: number, userId: number, projectId: number, status: string, createdAt: string): void {
  hub.db
    .prepare(
      `INSERT INTO tasks (id, public_id, user_id, project_id, title, status, created_at, auto_commit_push)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(id, `T-${id}`, userId, projectId, `task-${id}`, status, createdAt);
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-stats-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-stats-'));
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

describe('GET /api/stats/overview 两级权限', () => {
  it('未认证 → 401；非法查询参数 → 400', async () => {
    const anon = await app.inject({ method: 'GET', url: '/api/stats/overview' });
    expect(anon.statusCode).toBe(401);
    const userA = await login('ua@b.co');
    const bad = await app.inject({ method: 'GET', url: '/api/stats/overview?range=99d', headers: auth(userA) });
    expect(bad.statusCode).toBe(400);
  });

  it('普通用户：仅聚合自己的任务；scope=global 静默降级 mine', async () => {
    const userA = await login('ua2@b.co');
    const userB = await login('ub@b.co');
    // 项目归属：A→项目 11，B→项目 12（独立 id 防跨用例碰撞）
    seedProject(11, 1, 'p-a');
    seedProject(12, 2, 'p-b');
    // 用户 id 以实际登录序为准：查回两用户 id
    const idA = (hub.db.prepare("SELECT id FROM users WHERE email = 'ua2@b.co'").get() as { id: number }).id;
    const idB = (hub.db.prepare("SELECT id FROM users WHERE email = 'ub@b.co'").get() as { id: number }).id;
    hub.db.prepare('UPDATE projects SET user_id = ? WHERE id = 11').run(idA);
    hub.db.prepare('UPDATE projects SET user_id = ? WHERE id = 12').run(idB);
    seedTask(901, idA, 11, 'done', '2026-12-25T00:00:00.000Z');
    seedTask(902, idB, 12, 'done', '2026-12-25T00:00:00.000Z');

    const own = await app.inject({ method: 'GET', url: '/api/stats/overview?range=all', headers: auth(userA) });
    expect(own.statusCode).toBe(200);
    const ownBody = own.json();
    expect(StatsOverviewResponseSchema.parse(ownBody)).toEqual(ownBody);
    expect(ownBody.scope).toBe('mine');
    expect(ownBody.summary.completed_count).toBe(1); // 仅 A 的任务

    const forced = await app.inject({ method: 'GET', url: '/api/stats/overview?range=all&scope=global', headers: auth(userA) });
    expect(forced.json().scope).toBe('mine');
    expect(forced.json().summary.completed_count).toBe(1);

    // 他人项目下钻 → 404（IDOR not_found 语义）
    const cross = await app.inject({ method: 'GET', url: '/api/stats/overview?project_id=12', headers: auth(userA) });
    expect(cross.statusCode).toBe(404);
    expect(cross.json().error).toBe('not_found');

    // 自己的项目下钻 → 200 且回显
    const drilled = await app.inject({ method: 'GET', url: '/api/stats/overview?project_id=11', headers: auth(userA) });
    expect(drilled.statusCode).toBe(200);
    expect(drilled.json().project_id).toBe(11);
    expect(drilled.json().summary.completed_count).toBe(1);
  });

  it('管理员：缺省 global（含全体用户）；scope=mine 仅自己；任意项目下钻；不存在项目 404', async () => {
    const admin = await login('admin2@b.co', 'admin');
    const adminId = (hub.db.prepare("SELECT id FROM users WHERE email = 'admin2@b.co'").get() as { id: number }).id;
    seedProject(13, adminId, 'p-admin');
    seedTask(911, adminId, 13, 'done', '2026-12-25T00:00:00.000Z');

    const global = await app.inject({ method: 'GET', url: '/api/stats/overview?range=all', headers: auth(admin) });
    expect(global.statusCode).toBe(200);
    const g = global.json();
    expect(StatsOverviewResponseSchema.parse(g)).toEqual(g);
    expect(g.scope).toBe('global');
    // 全局口径 ≥ 管理员自己的任务数（前面用例已种入其他用户的 done 任务）
    expect(g.summary.completed_count).toBeGreaterThanOrEqual(1);

    const mine = await app.inject({ method: 'GET', url: '/api/stats/overview?range=all&scope=mine', headers: auth(admin) });
    expect(mine.json().scope).toBe('mine');
    expect(mine.json().summary.completed_count).toBe(1);

    // 管理员下钻他人项目（B 的项目 12）→ 200（全局视野）
    const drill = await app.inject({ method: 'GET', url: '/api/stats/overview?project_id=12', headers: auth(admin) });
    expect(drill.statusCode).toBe(200);
    expect(drill.json().project_id).toBe(12);

    const missing = await app.inject({ method: 'GET', url: '/api/stats/overview?project_id=99999', headers: auth(admin) });
    expect(missing.statusCode).toBe(404);
  });

  it('时间范围筛选经路由生效（7d 窗口外任务不计）', async () => {
    const user = await login('ur@b.co');
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email = 'ur@b.co'").get() as { id: number }).id;
    seedProject(14, uid, 'p-range');
    seedTask(921, uid, 14, 'done', '2026-12-25T00:00:00.000Z'); // 窗口内
    seedTask(922, uid, 14, 'done', '2020-01-01T00:00:00.000Z'); // 窗口外
    const r7 = await app.inject({ method: 'GET', url: '/api/stats/overview?range=7d', headers: auth(user) });
    expect(r7.json().summary.completed_count).toBe(1);
    const rAll = await app.inject({ method: 'GET', url: '/api/stats/overview?range=all', headers: auth(user) });
    expect(rAll.json().summary.completed_count).toBe(2);
  });
});