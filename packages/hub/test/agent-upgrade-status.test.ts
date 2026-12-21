/**
 * 升级可见性一期（docs/agent-upgrade.md §3/§4）：hub 基线 = 自己下发 tarball 的 VERSION 文件；
 * GET /api/agents 每行输出 upgrade_status（latest/behind/ahead/unknown）+ needs_upgrade 标记；
 * GET /install/agent-src.sha256 供安装器 --upgrade 校验 tarball（agent token 鉴权）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx, mkUser, mkProject, mkAgent, loginToken, PASSWORD } from './third-party/helpers.js';

const BASELINE = '0.2.0+abc1234';
const SHA256_HEX = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

let ctx: Ctx;
let dir: string;
let emptyDir: string;
let userToken: string;
let agentToken: string;
let agentId: number;

async function setVersion(version: string | null): Promise<void> {
  ctx.db.prepare('UPDATE agents SET version = ? WHERE id = ?').run(version, agentId);
}

async function listAgents(): Promise<Array<Record<string, unknown>>> {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/agents', headers: { authorization: `Bearer ${userToken}` } });
  expect(res.statusCode).toBe(200);
  return res.json().agents as Array<Record<string, unknown>>;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tr-upgstat-'));
  writeFileSync(join(dir, 'VERSION'), `${BASELINE}\n`);
  writeFileSync(join(dir, 'agent-src.tgz.sha256'), `${SHA256_HEX}  agent-src.tgz\n`);
  emptyDir = mkdtempSync(join(tmpdir(), 'tr-upgstat-empty-'));
  process.env.INSTALLER_DIR = dir;

  ctx = await startCtx('upgstat');
  const user = mkUser(ctx.db, 'upg@st.test', 'admin');
  const proj = mkProject(ctx.db, user.id);
  const made = mkAgent(ctx.db, user.id, proj.id);
  agentId = made.agent.id;
  agentToken = made.token;
  userToken = await loginToken(ctx.app, 'upg@st.test', PASSWORD);
});

afterAll(async () => {
  delete process.env.INSTALLER_DIR;
  await stopCtx(ctx);
  rmSync(dir, { recursive: true, force: true });
  rmSync(emptyDir, { recursive: true, force: true });
});

describe('GET /api/agents 升级状态列（基线 = INSTALLER_DIR/VERSION）', () => {
  it('version == 基线（含/不含 +sha）→ latest，needs_upgrade=false', async () => {
    await setVersion(BASELINE);
    let [a] = await listAgents();
    expect(a).toMatchObject({ upgrade_status: 'latest', needs_upgrade: false });
    await setVersion('0.2.0');
    [a] = await listAgents();
    expect(a).toMatchObject({ upgrade_status: 'latest', needs_upgrade: false });
  });

  it('version < 基线（旧硬编码 0.1.0）→ behind，needs_upgrade=true', async () => {
    await setVersion('0.1.0');
    const [a] = await listAgents();
    expect(a).toMatchObject({ upgrade_status: 'behind', needs_upgrade: true });
    await setVersion('0.1.9');
    const [b] = await listAgents();
    expect(b).toMatchObject({ upgrade_status: 'behind', needs_upgrade: true });
  });

  it('version > 基线 → ahead（本地开发版，不推送），needs_upgrade=false', async () => {
    await setVersion('0.3.0+deadbeef');
    const [a] = await listAgents();
    expect(a).toMatchObject({ upgrade_status: 'ahead', needs_upgrade: false });
  });

  it('version 缺失（从未 hello）或畸形 → unknown，needs_upgrade=false（不妄判）', async () => {
    await setVersion(null);
    let [a] = await listAgents();
    expect(a).toMatchObject({ upgrade_status: 'unknown', needs_upgrade: false });
    await setVersion('garbage');
    [a] = await listAgents();
    expect(a).toMatchObject({ upgrade_status: 'unknown', needs_upgrade: false });
  });

  it('基线缺失（镜像未内置 VERSION，开发源码运行）→ 全部 unknown', async () => {
    process.env.INSTALLER_DIR = emptyDir;
    await setVersion('0.1.0');
    const [a] = await listAgents();
    expect(a).toMatchObject({ upgrade_status: 'unknown', needs_upgrade: false });
    process.env.INSTALLER_DIR = dir;
  });
});

describe('GET /install/agent-src.sha256（安装器 --upgrade 校验和分发）', () => {
  it('无 token / 用户 JWT → 401；agent token → 200 hex 摘要', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/install/agent-src.sha256' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'GET', url: '/install/agent-src.sha256', headers: { authorization: `Bearer ${userToken}` } })).statusCode).toBe(401);
    const res = await ctx.app.inject({ method: 'GET', url: '/install/agent-src.sha256', headers: { authorization: `Bearer ${agentToken}` } });
    expect(res.statusCode).toBe(200);
    expect(String(res.body)).toContain(SHA256_HEX);
  });

  it('校验和文件缺失 → 503（installer_not_available，同 install.mjs 语义）', async () => {
    process.env.INSTALLER_DIR = emptyDir;
    const res = await ctx.app.inject({ method: 'GET', url: '/install/agent-src.sha256', headers: { authorization: `Bearer ${agentToken}` } });
    expect(res.statusCode).toBe(503);
    process.env.INSTALLER_DIR = dir;
  });
});