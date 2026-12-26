/**
 * T-113 Hub 限速分桶集成测试 + T-121 认证感知限速：
 * - /api/agent/* 机器流量独立配额 600/分：1 分钟内 >120 次并发 agent 附件下载不出现 429；
 * - T-121 认证感知分桶：持有效 JWT → u:<user_id> 桶 600/分（浏览器正常流量 >120 不再 429）；
 *   无/坏 token → ip:<req.ip> 桶维持 120/分（匿名防攻击语义保留）；
 * - trustProxy 按真实客户端（X-Forwarded-For）分桶：匿名 IP 预算按 XFF 隔离，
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
import { ANON_RATE_LIMIT_MAX, USER_RATE_LIMIT_MAX, buildApp } from '../src/app.js';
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
let user2Token: string;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-rl-db-'));
  dataDir = mkdtempSync(join(tmpdir(), 'tr-rl-data-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const user = createUser(hub.db, { email: 'rl@t.test', password_hash: hashPassword('longenough1'), name: 'n', role: 'user', status: 'active' });
  // 第二个用户：认证桶上限 601 次实测与「放宽 >120」用例桶隔离（u:<id> 按用户分桶）
  createUser(hub.db, { email: 'rl2@t.test', password_hash: hashPassword('longenough1'), name: 'n2', role: 'user', status: 'active' });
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
  user2Token = await loginToken(app, 'rl2@t.test');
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
});

describe('认证感知限速分桶（T-121）', () => {
  it('匿名 IP 桶 120/分：坏 token 请求 120 次内放行（401）、第 121 次 429；trustProxy XFF 隔离保留', async () => {
    // 坏 token → 验签失败落 ip 桶；限速 hook 先于认证链运行 → 预算内 401、桶满 429
    // （防攻击语义保留：攻击者无有效 token，照旧被 IP 限速）
    const anon = (xff: string): Promise<number> =>
      app.inject({ method: 'GET', url: '/api/agents', headers: { authorization: 'Bearer not-a-jwt', 'x-forwarded-for': xff } }).then((r) => r.statusCode);
    // A 桶（真实 IP 9.9.9.1）打满匿名预算 120：请求头带伪造最左值（Caddy 追加语义下
    // 头部 = 「伪造值, 真实IP」）——桶键必须是右侧真实 IP 而非最左伪造值（防公网 XFF 绕过限速）
    for (let i = 0; i < ANON_RATE_LIMIT_MAX - 1; i++) expect(await anon('5.5.5.5, 9.9.9.1')).toBe(401);
    expect(await anon('5.5.5.5, 9.9.9.1')).toBe(401); // 第 120 次：预算内
    expect(await anon('5.5.5.5, 9.9.9.1')).toBe(429); // 第 121 次：桶满
    // B 桶（反代后另一真实客户端）不受 A 桶耗尽影响——trustProxy 关时此处会 429（单桶共用）
    expect(await anon('9.9.9.2')).toBe(401);
    // 不带伪造值的同真实 IP 请求与带伪造值同桶：A 已耗尽 → 429（若桶键=最左伪造值此处会 401）
    expect(await anon('9.9.9.1')).toBe(429);
  });

  it('认证 u 桶与匿名 ip 桶互不干扰：同 XFF 下带有效 token 不受匿名桶耗尽影响', async () => {
    // 前用例已打满 ip:9.9.9.1（匿名桶）——同 IP 的认证请求走 u:<id> 桶，不受影响
    const res = await app.inject({ method: 'GET', url: '/api/agents', headers: { authorization: `Bearer ${userToken}`, 'x-forwarded-for': '5.5.5.5, 9.9.9.1' } });
    expect(res.statusCode).toBe(200);
  });

  it('认证 u 桶放宽 600/分：>120 次（匿名预算上限）带 token 请求全部放行', async () => {
    // u1 桶（本文件其他用例累计 +1）——打 121 次超过匿名预算 120，若仍按 IP 120/分此处必现 429
    for (let i = 0; i < ANON_RATE_LIMIT_MAX + 1; i++) {
      const res = await app.inject({ method: 'GET', url: '/api/agents', headers: { authorization: `Bearer ${userToken}` } });
      expect(res.statusCode).toBe(200);
    }
  });

  it('认证 u 桶上限 600/分：第 601 次起 429（独立用户 u2 桶隔离实测）', async () => {
    for (let i = 0; i < USER_RATE_LIMIT_MAX; i++) {
      const res = await app.inject({ method: 'GET', url: '/api/agents', headers: { authorization: `Bearer ${user2Token}` } });
      expect(res.statusCode).toBe(200);
    }
    const over = await app.inject({ method: 'GET', url: '/api/agents', headers: { authorization: `Bearer ${user2Token}` } });
    expect(over.statusCode).toBe(429);
  });
});