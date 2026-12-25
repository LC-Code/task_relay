import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { TASK_LIST_EXCLUDED_COLUMNS } from '@taskrelay/shared';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createProject, createTask, openDatabase, type HubDb } from '../src/db/index.js';

const SECRET = 'slim-secret-slim-secret-slim-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dataDir: string;
let dbDir: string;

/** 40KB 重文本列体（模拟带 diff/结果的重任务：列表行不应携带这 6 列） */
const HEAVY_BLOB = 'x'.repeat(40 * 1024);

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-slim-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-slim-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(dbDir, { recursive: true, force: true });
});

/** 直插用户（绕过注册路由限速）后登录取 token；登录路由本身另有测试覆盖 */
async function login(email: string): Promise<{ uid: number; token: string }> {
  if (!hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    hub.db
      .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
      .run(email, hashPassword('longenough1'), 'n', 'user', 'active');
  }
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'longenough1' } });
  const uid = (hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number }).id;
  return { uid, token: res.json<{ token: string }>().token };
}

const auth = (token: string): { authorization: string } => ({ authorization: `Bearer ${token}` });

/** 给任务 6 个重列写入 40KB 体（列名来自 shared 契约常量，静态白名单无注入面） */
function seedHeavyColumns(publicId: string): void {
  hub.db
    .prepare(`UPDATE tasks SET ${TASK_LIST_EXCLUDED_COLUMNS.map((c) => `${c} = ?`).join(', ')} WHERE public_id = ?`)
    .run(...TASK_LIST_EXCLUDED_COLUMNS.map(() => HEAVY_BLOB), publicId);
}

interface RawResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: Buffer;
}

/** node:http 原样收字节（fetch 会自动解压 gzip，量线载体积须用原始 socket 字节） */
function httpRaw(path: string, headers: Record<string, string>): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers as Record<string, string | undefined>, body: Buffer.concat(chunks) }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

describe('T-90 列表瘦身：GET /api/tasks 列集契约', () => {
  it('列表行不含 6 重列（description 保留）；详情接口仍含全列', async () => {
    const { uid, token } = await login('slim-cols@task.dev');
    const proj = createProject(hub.db, { user_id: uid, name: 'slim-cols', repo_path: '/tmp/slim-cols', base_branch: 'main' });
    const task = createTask(hub.db, {
      user_id: uid,
      project_id: proj.id,
      title: '重列任务',
      description: '编辑对话框预填依赖 description',
      priority: 'medium',
      permission_mode: null,
      timeout_s: null,
      max_budget_usd: null,
      auto_commit_push: 1,
      followup_of: null,
      parent_source: null,
    });
    seedHeavyColumns(task.public_id);

    const listRes = await app.inject({ method: 'GET', url: '/api/tasks', headers: auth(token) });
    expect(listRes.statusCode).toBe(200);
    const rows = listRes.json<{ tasks: Record<string, unknown>[] }>().tasks;
    const row = rows.find((r) => r.public_id === task.public_id);
    expect(row).toBeDefined();
    for (const col of TASK_LIST_EXCLUDED_COLUMNS) expect(row).not.toHaveProperty(col);
    // description 保留（EditTaskDialog 预填依赖）；轻字段齐备
    expect(row).toHaveProperty('description');
    expect(row).toHaveProperty('title');
    expect(row).toHaveProperty('status');

    const detailRes = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}`, headers: auth(token) });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json<{ task: Record<string, unknown> }>().task;
    // T-98 详情行瘦身：live_diff 全文剥离（改携 live_diff_files 清单；该 blob 无 diff --git 头 → 空清单），
    // 其余 5 个重列仍随详情接口下发全行
    expect(detail.live_diff).toBeNull();
    expect(detail.live_diff_files).toEqual([]);
    for (const col of TASK_LIST_EXCLUDED_COLUMNS.filter((c) => c !== 'live_diff')) expect(detail[col]).toBe(HEAVY_BLOB);
  });

  it('体积回归：种子 200 重任务列表 gzip 线载 <100KB，raw 作回涨护栏', async () => {
    const { uid, token } = await login('slim-size@task.dev');
    const proj = createProject(hub.db, { user_id: uid, name: 'slim-size', repo_path: '/tmp/slim-size', base_branch: 'main' });
    for (let i = 0; i < 200; i++) {
      const t = createTask(hub.db, {
        user_id: uid,
        project_id: proj.id,
        title: `load${i}`,
        description: null,
        priority: 'medium',
        permission_mode: null,
        timeout_s: null,
        max_budget_usd: null,
        auto_commit_push: 1,
        followup_of: null,
        parent_source: null,
      });
      seedHeavyColumns(t.public_id);
    }
    // DB 重列体 200×6×40KB ≈ 48MB：旧 SELECT * 下列表响应即该量级（截图 3.4MB/90 任务同源）

    const gz = await httpRaw('/api/tasks', { ...auth(token), 'accept-encoding': 'gzip' });
    expect(gz.status).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    // 验收口径 = 浏览器实际收到的响应体（gzip 随本任务启用；3.4MB 对照亦为线载口径）
    expect(gz.body.length).toBeLessThan(100 * 1024);

    const raw = await httpRaw('/api/tasks', { ...auth(token), 'accept-encoding': 'identity' });
    expect(raw.status).toBe(200);
    expect(raw.headers['content-encoding']).toBeUndefined();
    // 轻行 JSON 实测 ≈600B/行 → 200 行 ≈120-145KB（确认的 32 轻列集物理下限）；
    // raw 护栏防重列/重字段回涨列表，线载达标以 gzip 口径为准（见上）
    expect(raw.body.length).toBeLessThan(150 * 1024);
  });
});