/**
 * 升级执行核心（docs/agent-upgrade.md §10，一份实现两个入口：安装器 --upgrade / 二期推送帧）。
 * 约束：零外部依赖（node builtins）——staged dist 尚无 node_modules（npm ci 在换包之后）。
 * 测试策略：真 fs 临时目录 fixture + 注入 spawnImpl/platform（假 npm/systemctl）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installDeps,
  performUpgrade,
  restartAgent,
  runUpgradeCli,
  swapPackageDist,
  syncManifests,
  verifySha256,
  type SpawnLike,
} from '../src/upgrade.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'tr-upgrade-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 安装树 fixture：root/{package.json,package-lock.json,packages/<pkg>/{package.json,dist/}} */
function mkInstallRoot(root: string, lock: string, marker: string): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'taskrelay', version: '0.1.0', type: 'module' }));
  writeFileSync(join(root, 'package-lock.json'), lock);
  for (const pkg of ['agent', 'shared']) {
    const dir = join(root, 'packages', pkg);
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@taskrelay/${pkg}`, version: '0.1.0' }));
    writeFileSync(join(dir, 'dist', 'old-marker.txt'), marker);
  }
}

/** staged 解压树 fixture（tarball 形态）：同构 + agent dist/version.json */
function mkStagedRoot(root: string, lock: string, version: string, sha?: string): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'taskrelay', version: '0.1.0', type: 'module' }));
  writeFileSync(join(root, 'package-lock.json'), lock);
  mkdirSync(join(root, 'packages', 'web'), { recursive: true });
  writeFileSync(join(root, 'packages', 'web', 'package.json'), JSON.stringify({ name: '@taskrelay/web', version: '0.1.0' }));
  for (const pkg of ['agent', 'shared']) {
    const dir = join(root, 'packages', pkg);
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@taskrelay/${pkg}`, version }));
    writeFileSync(join(dir, 'dist', 'new-marker.txt'), 'new');
  }
  writeFileSync(
    join(root, 'packages', 'agent', 'dist', 'version.json'),
    JSON.stringify({ version, ...(sha ? { sha } : {}) }),
  );
}

/** 记录型 spawn 替身：按调用序返回预置 status（耗尽后沿用最后一个） */
function recordingSpawn(statuses: number[]): { spawn: SpawnLike; calls: Array<{ cmd: string; args: string[] }> } {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  let i = 0;
  const spawn: SpawnLike = (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    const status = statuses[Math.min(i, statuses.length - 1)] ?? 0;
    i += 1;
    return { status };
  };
  return { spawn, calls };
}

describe('verifySha256', () => {
  it('匹配（大小写不敏感/空白容忍）→ true；不匹配 → false', () => {
    const content = Buffer.from('taskrelay-agent-src');
    const hex = createHash('sha256').update(content).digest('hex');
    expect(verifySha256(content, hex)).toBe(true);
    expect(verifySha256(content, hex.toUpperCase())).toBe(true);
    expect(verifySha256(content, ` ${hex}  `)).toBe(true);
    expect(verifySha256(content, 'deadbeef')).toBe(false);
    expect(verifySha256(Buffer.from('other'), hex)).toBe(false);
  });
});

describe('swapPackageDist（原子 dist 换；旧 dist → dist.old 保留回滚）', () => {
  it('staged dist 落位 dist；旧 dist 保留为 dist.old', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-old', 'old');
    mkStagedRoot(staged, 'lock-old', '0.2.0');
    swapPackageDist(join(npmRoot, 'packages', 'agent'), join(staged, 'packages', 'agent'));
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist', 'new-marker.txt'), 'utf8')).toBe('new');
    // 旧 dist 整体保留于 dist.old（回滚地基）
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist.old', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(existsSync(join(npmRoot, 'packages', 'agent', 'dist.new'))).toBe(false);
  });

  it('幂等：残留 dist.old/dist.new 被清理；staged dist 缺失 → 抛错（旧树不动）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock', 'old');
    mkStagedRoot(staged, 'lock', '0.2.0');
    mkdirSync(join(npmRoot, 'packages', 'agent', 'dist.old'));
    writeFileSync(join(npmRoot, 'packages', 'agent', 'dist.old', 'stale.txt'), 'stale');
    mkdirSync(join(npmRoot, 'packages', 'agent', 'dist.new'));
    swapPackageDist(join(npmRoot, 'packages', 'agent'), join(staged, 'packages', 'agent'));
    expect(existsSync(join(npmRoot, 'packages', 'agent', 'dist.old', 'stale.txt'))).toBe(false);
    // staged dist 缺失
    expect(() => swapPackageDist(join(npmRoot, 'packages', 'shared'), join(staged, 'nope'))).toThrow(/staged dist missing/);
    expect(readFileSync(join(npmRoot, 'packages', 'shared', 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
  });
});

describe('syncManifests（root/workspace 清单同步；lockfile 变更检测）', () => {
  it('lock 相同 → lockChanged=false；清单被复制（含 web/hub workspace package.json）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-same', 'old');
    mkStagedRoot(staged, 'lock-same', '0.2.0');
    mkdirSync(join(staged, 'packages', 'hub'), { recursive: true });
    writeFileSync(join(staged, 'packages', 'hub', 'package.json'), JSON.stringify({ name: '@taskrelay/hub', version: '0.1.0' }));
    const r = syncManifests(npmRoot, staged);
    expect(r.lockChanged).toBe(false);
    expect(readFileSync(join(npmRoot, 'packages', 'web', 'package.json'), 'utf8')).toContain('@taskrelay/web');
    expect(readFileSync(join(npmRoot, 'packages', 'hub', 'package.json'), 'utf8')).toContain('@taskrelay/hub');
  });

  it('lock 不同 → lockChanged=true 且新 lockfile 落位', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-old', 'old');
    mkStagedRoot(staged, 'lock-new', '0.2.0');
    expect(syncManifests(npmRoot, staged).lockChanged).toBe(true);
    expect(readFileSync(join(npmRoot, 'package-lock.json'), 'utf8')).toBe('lock-new');
  });
});

describe('installDeps（package-lock 有变才 npm ci；失败回落裸 ci）', () => {
  it('主命令成功：npm ci --workspace @taskrelay/agent --omit=dev', () => {
    const { spawn, calls } = recordingSpawn([0]);
    expect(installDeps('/tmp/x', spawn)).toBe(true);
    expect(calls[0]).toMatchObject({ cmd: expect.stringMatching(/^npm(\.cmd)?$/), args: ['ci', '--workspace', '@taskrelay/agent', '--omit=dev'] });
    expect(calls).toHaveLength(1);
  });

  it('主命令失败 → 回落裸 npm ci；两者皆败 → false', () => {
    const a = recordingSpawn([1, 0]);
    expect(installDeps('/tmp/x', a.spawn)).toBe(true);
    expect(a.calls[1]).toMatchObject({ args: ['ci'] });
    const b = recordingSpawn([1, 1]);
    expect(installDeps('/tmp/x', b.spawn)).toBe(false);
  });
});

describe('restartAgent（三平台监督器重启）', () => {
  it('linux：用户级 systemd 成功即止', () => {
    const { spawn, calls } = recordingSpawn([0]);
    const r = restartAgent({ platform: 'linux', spawnImpl: spawn });
    expect(r).toEqual({ restarted: true });
    expect(calls[0]).toMatchObject({ cmd: 'systemctl', args: ['--user', 'restart', 'taskrelay-agent'] });
    expect(calls).toHaveLength(1);
  });

  it('linux：用户级失败 → 系统级；两者皆败 → restarted=false + 手动重启提示', () => {
    const a = recordingSpawn([1, 0]);
    expect(restartAgent({ platform: 'linux', spawnImpl: a.spawn })).toEqual({ restarted: true });
    expect(a.calls[1]).toMatchObject({ cmd: 'systemctl', args: ['restart', 'taskrelay-agent'] });
    const b = recordingSpawn([1, 1]);
    const r = restartAgent({ platform: 'linux', spawnImpl: b.spawn });
    expect(r.restarted).toBe(false);
    expect(r.hint).toMatch(/systemctl --user restart taskrelay-agent/);
  });

  it('darwin：launchctl kickstart -k gui/<uid>/com.taskrelay.agent', () => {
    const { spawn, calls } = recordingSpawn([0]);
    const r = restartAgent({ platform: 'darwin', spawnImpl: spawn });
    expect(r.restarted).toBe(true);
    expect(calls[0]!.cmd).toBe('launchctl');
    expect(calls[0]!.args).toEqual(['kickstart', '-k', `gui/${process.getuid?.() ?? 0}/com.taskrelay.agent`]);
  });

  it('win32：schtasks /End + /Run TaskRelayAgent', () => {
    const { spawn, calls } = recordingSpawn([0, 0]);
    const r = restartAgent({ platform: 'win32', spawnImpl: spawn });
    expect(r.restarted).toBe(true);
    expect(calls.map((c) => c.args[0])).toEqual(['/End', '/Run']);
    expect(calls.every((c) => c.args.includes('TaskRelayAgent'))).toBe(true);
  });
});

describe('performUpgrade（编排：换包 → lockfile 有变才装依赖 → 重启 → 报新版本）', () => {
  it('lock 无变：跳过 npm ci；dist 换毕；重启尝试；版本上报 x.y.z+sha', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-same', 'old');
    mkStagedRoot(staged, 'lock-same', '0.2.0', 'a0ff2ca');
    const { spawn, calls } = recordingSpawn([0]);
    const r = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: spawn });
    expect(r.ok).toBe(true);
    expect(r.version).toBe('0.2.0+a0ff2ca');
    expect(r.restarted).toBe(true);
    // 无 npm ci（lock 相同），只有 systemctl 重启
    expect(calls.every((c) => c.cmd === 'systemctl')).toBe(true);
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist', 'new-marker.txt'), 'utf8')).toBe('new');
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist.old', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(npmRoot, 'packages', 'shared', 'dist', 'new-marker.txt'), 'utf8')).toBe('new');
  });

  it('lock 有变：npm ci 被调用且成功 → ok', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-old', 'old');
    mkStagedRoot(staged, 'lock-new', '0.2.0');
    const ok = recordingSpawn([0, 0]);
    const rOk = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: ok.spawn });
    expect(rOk.ok).toBe(true);
    expect(ok.calls.some((c) => c.args[0] === 'ci')).toBe(true);
  });

  it('npm ci 两连败 → ok=false stage=deps（换包已发生，dist.old 可回滚）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-old', 'old');
    mkStagedRoot(staged, 'lock-new', '0.2.0');
    const bad = recordingSpawn([1, 1, 0]);
    const rBad = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: bad.spawn });
    expect(rBad).toMatchObject({ ok: false, stage: 'deps' });
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist.old', 'old-marker.txt'), 'utf8')).toBe('old');
  });

  it('staged 缺 agent dist → ok=false stage=swap（安装树不动）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock', 'old');
    mkStagedRoot(staged, 'lock', '0.2.0');
    rmSync(join(staged, 'packages', 'agent', 'dist'), { recursive: true, force: true });
    const r = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: recordingSpawn([0]).spawn });
    expect(r).toMatchObject({ ok: false, stage: 'swap' });
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
  });
});

describe('runUpgradeCli（安装器 --upgrade 调用的 CLI 入口）', () => {
  it('缺参 → ok=false（usage 提示）', () => {
    const r = runUpgradeCli([]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/usage/i);
  });

  it('正常参数 → 委托 performUpgrade（fixture 树换包成功）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock', 'old');
    mkStagedRoot(staged, 'lock', '0.2.0', 'abc1234');
    const r = runUpgradeCli(['--staged-root', staged, '--npm-root', npmRoot], {
      platform: 'linux',
      spawnImpl: recordingSpawn([0]).spawn,
    });
    expect(r.ok).toBe(true);
    expect(r.version).toBe('0.2.0+abc1234');
  });
});