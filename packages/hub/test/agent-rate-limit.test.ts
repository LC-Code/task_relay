/**
 * T-113 Hub 限速分桶集成测试：
 * - /api/agent/* 机器流量独立配额 600/分：1 分钟内 >120 次并发 agent 附件下载不出现 429；
 * - trustProxy 按真实客户端（X-Forwarded-For）分桶：全局 120/分预算按 XFF 隔离，
 *   反代单桶共用问题消除（A 桶耗尽不影响 B 桶）；
 * - 登录等严格限速路由级覆盖不动（auth 测试另覆盖 5/分）。
 * 独立 app 实例（限流桶隔离——先例 upload-download.test.ts）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { generateAgentToken } from '../src/auth/tokens.js';
import { createAgent, createProject, createUser, openDatabase, type HubDb } from '../src/db/index.js';
import { loginToken } from './third-party/helpers.js';

const SECRET = 'rate-limit-secret-rate-limit-secret';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('img-bytes')]);
const AGENT_DOWNLOAD_COUNT = 150; // > 全局 120/分预算：证明 agent 桶独立且 ≥600
let hub: HubDb;
let app: FastifyInstance;
let dbDir: string;
let dataDir: string;
let agentKey: string;
let uploadId: number;
let userToken: string;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-rl-db-'));
  dataDir = mkdtempSync(join(tmpdir(), 'tr-rl-data-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const user = createUser(hub.db, { email: 'rl@t.test', password_hash: hashPassword('longenough1'), name: 'n', role: 'user', status: 'active' });
  const project = createProject(hub.db, { user_id: user.id, name: 'p', repo_path: '/home/u/p', base_branch: 'main' });
  const { token, hash, mask } = generateAgentToken();
  createAgent(hub.db, {
    user_id: user.id,
    project_id: project.id,
    name: 'rl-agent',
    token_hash: hash,
    key_mask: mask,
    allowed_workdirs: [],
    max_concurrency: 1,
  });
  agentKey = token;
  userToken = await loginToken(app, 'rl@t.test');
  // 预上传 PNG（真实落盘）→ 附件下载目标
  const boundary = '----trlboundary';
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([Buffer.from(head, 'utf8'), PNG, Buffer.from(tail, 'utf8')]);
  const up = await app.inject({
    method: 'POST',
    url: '/api/uploads',
    headers: { authorization: `Bearer ${userToken}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: body,
  });
  expect(up.statusCode).toBe(201);
  uploadId = (up.json().upload as { id: number }).id;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('/api/agent/* 独立限速配额（T-113）', () => {
  it('1 分钟内 >120 次并发 agent 附件下载不出现 429', async () => {
    const reqs = Array.from({ length: AGENT_DOWNLOAD_COUNT }, () =>
      app.inject({ method: 'GET', url: `/api/agent/uploads/${uploadId}`, headers: { 'x-agent-key': `Bearer ${agentKey}` } }),
    );
    const results = await Promise.all(reqs);
    const statuses = results.map((r) => r.statusCode);
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(statuses.filter((s) => s === 429)).toHaveLength(0);
  });

  it('trustProxy 分桶：XFF 隔离全局 120/分预算（A 桶耗尽不影响 B 桶）', async () => {
    const hit = (xff: string): Promise<number> =>
      app.inject({ method: 'GET', url: '/api/agents', headers: { authorization: `Bearer ${userToken}`, 'x-forwarded-for': xff } }).then((r) => r.statusCode);
    // A 桶打满全局预算 120（前 119 + 第 120 次仍 200）；请求头带伪造最左值（Caddy 追加语义下
    // 头部 = 「伪造值, 真实IP」）——桶键必须是右侧真实 IP 而非最左伪造值（防公网 XFF 绕过限速）
    for (let i = 0; i < 119; i++) expect(await hit('5.5.5.5, 9.9.9.1')).toBe(200);
    expect(await hit('5.5.5.5, 9.9.9.1')).toBe(200); // 第 120 次：预算内
    // B 桶（反代后另一真实客户端）不受 A 桶耗尽影响——trustProxy 关时此处会 429（单桶共用）
    expect(await hit('9.9.9.2')).toBe(200);
    // 不带伪造值的同真实 IP 请求与带伪造值同桶：A 已耗尽 → 429（若桶键=最左伪造值此处会 200）
    expect(await hit('9.9.9.1')).toBe(429);
  });
});