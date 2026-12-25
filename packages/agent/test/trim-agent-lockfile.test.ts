/**
 * tarball 清单裁剪脚本（deploy/trim-agent-lockfile.mjs，升级 deps 自锁根治①）测试。
 * fixture 为合成 mini-lockfile（lockfile v3）：覆盖闭包保留（生产依赖/可选平台二进制/自动安装 peer/
 * 嵌套条目/workspace link）、剔除（hub/web 专属/dev/不可达）、可选 peer 未解析跳过、
 * 失配 fail loud、确定性输出与 CLI 文件落盘。
 * 真实仓库上的 npm ci 经验性验证记录见 docs/agent-upgrade.md §10（2026-12-26，npm 11.17）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_TARBALL_WORKSPACES, trimAgentLockfile } from '../../../deploy/trim-agent-lockfile.mjs';

const SCRIPT = fileURLToPath(new URL('../../../deploy/trim-agent-lockfile.mjs', import.meta.url));

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'tr-trim-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 合成 mini 仓库清单：agent 生产闭包 = dep-a(+嵌套 nested-dep、可选 plat-bin、可选未解析 maybe-peer、peer-host→peer-lib) + zod；
 *  hub/web 专属（fastify/react）、dev（vitest）、不可达（unreachable）均不得进入裁剪产物 */
function fixture() {
  const rootPkg = {
    name: 'fixture',
    version: '0.1.0',
    private: true,
    type: 'module',
    workspaces: ['packages/shared', 'packages/hub', 'packages/agent', 'packages/web'],
    scripts: { build: 'npm run build --workspaces' },
    allowScripts: { 'better-sqlite3@13.2.0': true },
  };
  const lock = {
    name: 'fixture',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture', version: '0.1.0', workspaces: ['packages/shared', 'packages/hub', 'packages/agent', 'packages/web'] },
      'packages/agent': {
        name: '@taskrelay/agent',
        version: '1.0.0',
        dependencies: { '@taskrelay/shared': '*', 'dep-a': '^1.0.0', 'peer-host': '^2.0.0' },
        devDependencies: { vitest: '^1.0.0' },
      },
      'packages/shared': { name: '@taskrelay/shared', version: '0.1.0', dependencies: { zod: '^4.0.0' } },
      'packages/hub': { name: '@taskrelay/hub', version: '0.1.0', dependencies: { fastify: '^5.0.0' } },
      'packages/web': { name: '@taskrelay/web', version: '0.1.0', dependencies: { react: '^19.0.0' } },
      'node_modules/@taskrelay/agent': { resolved: 'packages/agent', link: true },
      'node_modules/@taskrelay/shared': { resolved: 'packages/shared', link: true },
      'node_modules/@taskrelay/hub': { resolved: 'packages/hub', link: true },
      'node_modules/@taskrelay/web': { resolved: 'packages/web', link: true },
      'node_modules/dep-a': {
        version: '1.2.3',
        dependencies: { 'nested-dep': '^1.0.0' },
        optionalDependencies: { 'plat-bin': '^3.0.0' },
        peerDependencies: { 'maybe-peer': '^1.0.0' },
        peerDependenciesMeta: { 'maybe-peer': { optional: true } },
      },
      'node_modules/dep-a/node_modules/nested-dep': { version: '1.1.1' },
      'node_modules/plat-bin': { version: '3.0.0', optional: true, os: ['linux'], cpu: ['x64'] },
      'node_modules/peer-host': { version: '2.0.0', peerDependencies: { 'peer-lib': '^1.0.0' } },
      'node_modules/peer-lib': { version: '1.0.0', peer: true },
      'node_modules/zod': { version: '4.0.0' },
      'node_modules/fastify': { version: '5.0.0' },
      'node_modules/react': { version: '19.0.0' },
      'node_modules/vitest': { version: '1.0.0', dev: true },
      'node_modules/unreachable': { version: '9.9.9' },
    },
  };
  const workspaceManifests = {
    'packages/agent': {
      name: '@taskrelay/agent',
      version: '1.0.0',
      type: 'module',
      main: './dist/index.js',
      dependencies: { '@taskrelay/shared': '*', 'dep-a': '^1.0.0', 'peer-host': '^2.0.0' },
      devDependencies: { vitest: '^1.0.0', typescript: '^5.0.0' },
      scripts: { build: 'tsc -b' },
    },
    'packages/shared': {
      name: '@taskrelay/shared',
      version: '0.1.0',
      dependencies: { zod: '^4.0.0' },
      devDependencies: { vitest: '^1.0.0' },
    },
  };
  return { rootPkg, lock, workspaceManifests };
}

const EXPECTED_KEEP = [
  '',
  'node_modules/@taskrelay/agent',
  'node_modules/@taskrelay/shared',
  'node_modules/dep-a',
  'node_modules/dep-a/node_modules/nested-dep',
  'node_modules/peer-host',
  'node_modules/peer-lib',
  'node_modules/plat-bin',
  'node_modules/zod',
  'packages/agent',
  'packages/shared',
].sort();

describe('trimAgentLockfile（纯函数：agent+shared 生产闭包裁剪）', () => {
  it('闭包保留/剔除正确：生产边（含可选平台二进制、自动安装 peer、嵌套条目、workspace link）保留；hub/web 专属、dev、不可达剔除', () => {
    const { rootPkg, lock, workspaceManifests } = fixture();
    const r = trimAgentLockfile({ rootPkg, lock, workspaceManifests });
    expect(Object.keys(r.packageLock.packages).sort()).toEqual(EXPECTED_KEEP);
    // root 条目 workspaces 同步裁剪（源顺序）；其余 root 字段原样
    expect(r.packageLock.packages['']!.workspaces).toEqual(['packages/shared', 'packages/agent']);
    expect(r.packageLock.packages['']!.name).toBe('fixture');
    // root package.json：仅裁 workspaces（scripts/allowScripts 等惰性字段原样——安装树中无害）
    expect(r.packageJson.workspaces).toEqual(['packages/shared', 'packages/agent']);
    expect(r.packageJson.name).toBe('fixture');
    expect(r.packageJson.scripts).toEqual({ build: 'npm run build --workspaces' });
    // workspace 清单：剥 devDependencies（npm ci sync 检查结构性要求），dependencies/scripts 原样
    const am = r.workspacePackageJsons['packages/agent']!;
    expect(am).not.toHaveProperty('devDependencies');
    expect(am.dependencies).toEqual({ '@taskrelay/shared': '*', 'dep-a': '^1.0.0', 'peer-host': '^2.0.0' });
    expect(am.scripts).toEqual({ build: 'tsc -b' });
    expect(r.workspacePackageJsons['packages/shared']!).not.toHaveProperty('devDependencies');
    // 统计：可选未解析边（peerDependenciesMeta 标记 optional）跳过不抛
    expect(r.stats.kept).toBe(EXPECTED_KEEP.length);
    expect(r.stats.total).toBe(19);
    expect(r.stats.skippedOptional.some((s) => s.startsWith('maybe-peer'))).toBe(true);
  });

  it('输入 lockfile 顶层字段保留（name/lockfileVersion 等原样传递）', () => {
    const { rootPkg, lock, workspaceManifests } = fixture();
    const r = trimAgentLockfile({ rootPkg, lock, workspaceManifests });
    expect(r.packageLock.lockfileVersion).toBe(3);
    expect(r.packageLock.name).toBe('fixture');
  });

  it('确定性：同输入两次调用输出序列化完全一致（构建可重现）', () => {
    const a = fixture();
    const b = fixture();
    const r1 = trimAgentLockfile(a);
    const r2 = trimAgentLockfile(b);
    expect(JSON.stringify(r1.packageLock)).toBe(JSON.stringify(r2.packageLock));
    expect(JSON.stringify(r1.packageJson)).toBe(JSON.stringify(r2.packageJson));
  });

  it('非可选依赖边不可解析 → 抛错（fail loud，绝不下发坏 tarball）', () => {
    const { rootPkg, lock, workspaceManifests } = fixture();
    (lock.packages['packages/agent'] as Record<string, unknown>).dependencies = { ghost: '^1.0.0' };
    expect(() => trimAgentLockfile({ rootPkg, lock, workspaceManifests })).toThrow(/ghost/);
  });

  it('生产边解析到 dev 条目 → 抛错（lockfile 异常拒绝下发）', () => {
    const { rootPkg, lock, workspaceManifests } = fixture();
    (lock.packages['node_modules/zod'] as Record<string, unknown>).dev = true;
    expect(() => trimAgentLockfile({ rootPkg, lock, workspaceManifests })).toThrow(/dev 条目/);
  });

  it('lockfileVersion 非 3 / 缺 workspace 清单 / lockfile 缺 workspace 条目 → 抛错', () => {
    const base = fixture();
    expect(() => trimAgentLockfile({ ...base, lock: { ...base.lock, lockfileVersion: 2 } })).toThrow(/lockfileVersion 3/);
    const noManifest = fixture();
    delete (noManifest.workspaceManifests as Record<string, unknown>)['packages/shared'];
    expect(() => trimAgentLockfile(noManifest)).toThrow(/packages\/shared/);
    const noEntry = fixture();
    delete noEntry.lock.packages['packages/shared'];
    expect(() => trimAgentLockfile(noEntry)).toThrow(/lockfile 缺 workspace 条目/);
  });

  it('AGENT_TARBALL_WORKSPACES 与 swap 包一致（agent+shared）', () => {
    expect(AGENT_TARBALL_WORKSPACES).toEqual(['packages/agent', 'packages/shared']);
  });
});

describe('trim-agent-lockfile.mjs CLI（文件落盘 + 退出码）', () => {
  /** fixture 仓库目录落盘 */
  function mkRepo(): { repo: string; out: string } {
    const repo = tmp();
    const { rootPkg, lock, workspaceManifests } = fixture();
    writeFileSync(join(repo, 'package.json'), JSON.stringify(rootPkg, null, 2));
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(lock, null, 2));
    for (const ws of AGENT_TARBALL_WORKSPACES) {
      mkdirSync(join(repo, ws), { recursive: true });
      writeFileSync(join(repo, ws, 'package.json'), JSON.stringify(workspaceManifests[ws], null, 2));
    }
    return { repo, out: join(tmp(), 'out') };
  }

  it('正常裁剪：三件套落盘且内容与纯函数一致；stdout 汇报条目数', () => {
    const { repo, out } = mkRepo();
    const stdout = execFileSync(process.execPath, [SCRIPT, '--repo-root', repo, '--out', out], { encoding: 'utf8' });
    expect(stdout).toContain('19 → 11 entries');
    const lockOnDisk = JSON.parse(readFileSync(join(out, 'package-lock.json'), 'utf8'));
    expect(Object.keys(lockOnDisk.packages).sort()).toEqual(EXPECTED_KEEP);
    const pkgOnDisk = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'));
    expect(pkgOnDisk.workspaces).toEqual(['packages/shared', 'packages/agent']);
    const agentOnDisk = JSON.parse(readFileSync(join(out, 'packages/agent/package.json'), 'utf8'));
    expect(agentOnDisk).not.toHaveProperty('devDependencies');
  });

  it('清单失配（不可解析依赖）→ 退出码 1 + stderr 汇报（构建中断，不下发坏产物）', () => {
    const { repo, out } = mkRepo();
    const lockPath = join(repo, 'package-lock.json');
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    lock.packages['packages/agent'].dependencies = { ghost: '^1.0.0' };
    writeFileSync(lockPath, JSON.stringify(lock, null, 2));
    try {
      execFileSync(process.execPath, [SCRIPT, '--repo-root', repo, '--out', out], { encoding: 'utf8', stdio: 'pipe' });
      expect.unreachable('失配清单必须以非零退出码中断');
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      expect(e.status).toBe(1);
      expect(e.stderr).toContain('ghost');
    }
  });
});