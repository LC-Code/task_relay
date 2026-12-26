/**
 * 升级执行核心（docs/agent-upgrade.md §10，一份实现两个入口：安装器 --upgrade / 二期推送帧）。
 * 约束：零外部依赖（node builtins）——staged dist 尚无 node_modules（npm ci 在换包之后）。
 * 测试策略：真 fs 临时目录 fixture + 注入 spawnImpl/platform（假 npm/systemctl）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDepsEnv,
  collectOutputTail,
  depsLockHash,
  depsUpToDate,
  installDeps,
  performUpgrade,
  performUpgradeCore,
  readInstalledVersion,
  restartAgent,
  resolveNpmCommand,
  runUpgradeCli,
  swapPackageDist,
  syncManifests,
  verifySha256,
  writeDepsMarker,
  type SpawnLike,
  type SpawnResultLike,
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

/** deps 标记 fixture：按 lock 内容写 node_modules/.taskrelay-deps-lock（模拟已装依赖的安装树） */
function mkDepsMarker(npmRoot: string, lock: string): void {
  writeFileSync(join(npmRoot, 'package-lock.json'), lock);
  writeDepsMarker(npmRoot);
}

/** 记录型 spawn 替身：按调用序返回预置 status（耗尽后沿用最后一个）；opts 一并记录（env 断言用） */
function recordingSpawn(statuses: number[]): { spawn: SpawnLike; calls: Array<{ cmd: string; args: string[]; opts?: Record<string, unknown> }> } {
  const calls: Array<{ cmd: string; args: string[]; opts?: Record<string, unknown> }> = [];
  let i = 0;
  const spawn: SpawnLike = (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts });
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

describe('resolveNpmCommand（npm 定位链：node 同目录兄弟优先，回落 PATH）', () => {
  it('node 同目录存在 npm 兄弟 → 直接用绝对路径（受限 PATH 下可用）', () => {
    const bin = tmp();
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\n');
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n');
    expect(resolveNpmCommand(join(bin, 'node'), 'linux')).toBe(join(bin, 'npm'));
  });

  it('同目录无 npm 兄弟 → 回落 PATH 裸命令；win32 为 npm.cmd（兄弟存在时 shell 引号包裹）', () => {
    const bin = tmp();
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n');
    expect(resolveNpmCommand(join(bin, 'node'), 'linux')).toBe('npm');
    expect(resolveNpmCommand(join(bin, 'node'), 'win32')).toBe('npm.cmd');
    writeFileSync(join(bin, 'npm.cmd'), '@echo off\r\n');
    expect(resolveNpmCommand(join(bin, 'node'), 'win32')).toBe(`"${join(bin, 'npm.cmd')}"`);
  });
});

describe('collectOutputTail（失败诊断输出尾部 ≤2KB）', () => {
  it('合并 spawn 错误 + stdout + stderr；截尾保留尾部', () => {
    const big = 'HEAD-MARKER' + 'A'.repeat(3000) + 'TAIL-MARKER';
    const r = collectOutputTail([{ status: 1, stdout: 'warn line', stderr: big }]);
    expect(r).toContain('TAIL-MARKER');
    expect(r).not.toContain('HEAD-MARKER'); // 头部被截去
    expect(Buffer.byteLength(r, 'utf8')).toBeLessThanOrEqual(2048);
  });

  it('ENOENT（status null + error）→ 错误消息进尾部；空输出 → 空串', () => {
    const r = collectOutputTail([
      { status: null, error: new Error('spawn npm ENOENT') },
      { status: null, error: new Error('spawn npm ENOENT') },
    ]);
    expect(r).toContain('spawn npm ENOENT');
    expect(collectOutputTail([{ status: 1 }])).toBe('');
    expect(collectOutputTail([])).toBe('');
  });
});

describe('deps 标记（node_modules/.taskrelay-deps-lock = lock sha256；T-96 幂等）', () => {
  it('lock 缺失 → depsLockHash null / depsUpToDate false / writeDepsMarker 抛错', () => {
    const root = tmp();
    expect(depsLockHash(root)).toBeNull();
    expect(depsUpToDate(root)).toBe(false);
    expect(() => writeDepsMarker(root)).toThrow(/package-lock.json missing/);
  });

  it('writeDepsMarker 落盘 → depsUpToDate true；标记内容 = lock sha256（换 lock → 不匹配必装）', () => {
    const root = tmp();
    writeFileSync(join(root, 'package-lock.json'), 'lock-v2');
    writeDepsMarker(root);
    const hash = createHash('sha256').update('lock-v2').digest('hex');
    expect(depsUpToDate(root)).toBe(true);
    expect(readFileSync(join(root, 'node_modules', '.taskrelay-deps-lock'), 'utf8')).toBe(`${hash}\n`);
    writeFileSync(join(root, 'package-lock.json'), 'lock-v3');
    expect(depsUpToDate(root)).toBe(false);
    writeFileSync(join(root, 'node_modules', '.taskrelay-deps-lock'), 'stale-hash\n');
    expect(depsUpToDate(root)).toBe(false);
  });
});

describe('installDeps（定位链解析 npm；失败输出截尾拼入 error）', () => {
  it('主命令成功：npm ci --workspace @taskrelay/agent --omit=dev（execPath 无兄弟 → PATH 回落）', () => {
    const { spawn, calls } = recordingSpawn([0]);
    const r = installDeps('/tmp/x', { spawnImpl: spawn, execPath: '/no-such-dir/node' });
    expect(r).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ cmd: 'npm', args: ['ci', '--workspace', '@taskrelay/agent', '--omit=dev'] });
    expect(calls).toHaveLength(1);
  });

  it('node 同目录兄弟存在 → 用兄弟绝对路径（无 shell）', () => {
    const bin = tmp();
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\n');
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n');
    const { spawn, calls } = recordingSpawn([0]);
    installDeps('/tmp/x', { spawnImpl: spawn, execPath: join(bin, 'node') });
    expect(calls[0]!.cmd).toBe(join(bin, 'npm'));
  });

  it('主命令失败 → 回落裸 npm ci；三级皆败 → ok=false + error', () => {
    const a = recordingSpawn([1, 0]);
    expect(installDeps('/tmp/x', { spawnImpl: a.spawn, execPath: '/no-such-dir/node' })).toEqual({ ok: true });
    expect(a.calls[1]).toMatchObject({ args: ['ci'] });
    expect(a.calls).toHaveLength(2); // 第 2 级成功即止（降级不触发）
    const b = recordingSpawn([1, 1]);
    const r = installDeps('/tmp/x', { spawnImpl: b.spawn, execPath: '/no-such-dir/node' });
    expect(r).toEqual({ ok: false, error: 'npm ci failed' });
    expect(b.calls).toHaveLength(3); // 三级阶梯全走（含 --ignore-scripts 降级）
  });

  it('主+回落皆败 → --ignore-scripts 降级成功：第 3 级参数正确 + NOTE 留痕 + ok=true（根治②）', () => {
    const logs: string[] = [];
    const { spawn, calls } = recordingSpawn([1, 1, 0]);
    const r = installDeps('/tmp/x', { spawnImpl: spawn, execPath: '/no-such-dir/node', log: (l) => logs.push(l) });
    expect(r).toEqual({ ok: true });
    expect(calls.map((c) => c.args)).toEqual([
      ['ci', '--workspace', '@taskrelay/agent', '--omit=dev'],
      ['ci'],
      ['ci', '--ignore-scripts'],
    ]);
    // 降级成功必须留痕（安全论证见 installDeps 注释：闭包零 lifecycle 脚本、原生模块 hub 专属）
    expect(logs.join('\n')).toContain('--ignore-scripts');
    expect(logs.join('\n')).not.toContain('npm ci output tail'); // 成功路径不记失败尾部
  });

  it('三级皆败 → error 尾部含各级输出（stage/error 可见性保持：透传 upgrade_failed → hub/UI）', () => {
    const spawn: SpawnLike = (_cmd, args) => ({ status: 1, stderr: `FAIL[${args.join(' ')}]` });
    const r = installDeps('/tmp/x', { spawnImpl: spawn, execPath: '/no-such-dir/node' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^npm ci failed: /);
    expect(r.error).toContain('FAIL[ci --workspace @taskrelay/agent --omit=dev]');
    expect(r.error).toContain('FAIL[ci]');
    expect(r.error).toContain('FAIL[ci --ignore-scripts]'); // 末级输出必在尾部
  });

  it('失败输出采集：尾部 ≤2KB 拼入 error（透传 upgrade_failed → hub/UI）', () => {
    const stderr = 'HEAD-MARKER' + 'A'.repeat(3000) + 'REAL-NPM-ERROR';
    const spawn: SpawnLike = () => ({ status: 1, stdout: 'npm warn', stderr });
    const r = installDeps('/tmp/x', { spawnImpl: spawn, execPath: '/no-such-dir/node' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^npm ci failed: /);
    expect(r.error).toContain('REAL-NPM-ERROR');
    expect(r.error).not.toContain('HEAD-MARKER'); // 头部截去，只留尾部
    expect(Buffer.byteLength(r.error!, 'utf8')).toBeLessThanOrEqual('npm ci failed: '.length + 2048);
  });

  it('spawn ENOENT（受限 PATH 无兄弟）→ 错误消息拼入 error', () => {
    const spawn: SpawnLike = () => ({ status: null, error: new Error('spawn npm ENOENT') });
    const r = installDeps('/tmp/x', { spawnImpl: spawn, execPath: '/no-such-dir/node' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('spawn npm ENOENT');
  });
});

describe('installDeps 受限 PATH 模拟（systemd --user：PATH 不含 nvm bin，T-96 验收）', () => {
  const stripPath = (dir: string): () => void => {
    const old = process.env.PATH;
    process.env.PATH = dir;
    return () => {
      process.env.PATH = old;
    };
  };

  it.runIf(process.platform !== 'win32')('PATH 清空：node 同目录兄弟 npm 解析 → 升级依赖安装成功', () => {
    const root = tmp();
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    const npmLog = join(root, 'npm-invocations.log');
    // 假 npm：记录调用参数 + 产出 stdout（stdio pipe 采集路径）
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "npm $@" >> ${JSON.stringify(npmLog)}\necho "fake npm ran"\nexit 0\n`);
    chmodSync(join(bin, 'npm'), 0o755);
    mkdirSync(join(root, 'empty-path'), { recursive: true });
    const npmRoot = join(root, 'install');
    mkdirSync(npmRoot, { recursive: true });
    writeFileSync(join(npmRoot, 'package.json'), '{"name":"taskrelay","type":"module"}');
    writeFileSync(join(npmRoot, 'package-lock.json'), '{"lock":true}');
    const logs: string[] = [];
    const restore = stripPath(join(root, 'empty-path'));
    let r: { ok: boolean; error?: string };
    try {
      r = installDeps(npmRoot, { execPath: join(bin, 'node'), log: (l) => logs.push(l) });
    } finally {
      restore();
    }
    expect(r).toEqual({ ok: true });
    expect(readFileSync(npmLog, 'utf8')).toContain('--workspace @taskrelay/agent');
    expect(logs.join('\n')).not.toContain('npm ci output tail');
  });

  it.runIf(process.platform !== 'win32')('PATH 清空且无兄弟 npm → 真实 ENOENT 进入 error（负向对照）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    mkdirSync(npmRoot, { recursive: true });
    writeFileSync(join(npmRoot, 'package.json'), '{"name":"taskrelay"}');
    writeFileSync(join(npmRoot, 'package-lock.json'), '{"lock":true}');
    mkdirSync(join(root, 'empty-path'), { recursive: true });
    const restore = stripPath(join(root, 'empty-path'));
    let r: { ok: boolean; error?: string };
    try {
      r = installDeps(npmRoot, { execPath: join(root, 'bare', 'node') });
    } finally {
      restore();
    }
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/spawn(Sync)? npm ENOENT/);
  });

  it.runIf(process.platform !== 'win32')(
    '假 npm 带 #!/usr/bin/env node shebang + PATH 清空 → PATH 增强后 npm 正常启动（第二十五次发版事故复现）',
    () => {
      const root = tmp();
      const bin = join(root, 'bin');
      mkdirSync(bin, { recursive: true });
      const nodeLog = join(root, 'node-invocations.log');
      // 真实 npm 是 #!/usr/bin/env node 脚本：受限 PATH 下 env 找不到 node → npm 启动即挂
      // （`/usr/bin/env: 'node': No such file or directory`，--ignore-scripts 降级也救不了）
      writeFileSync(join(bin, 'npm'), '#!/usr/bin/env node\nexit 0\n');
      chmodSync(join(bin, 'npm'), 0o755);
      // 假 node：记录 env 解析后传入的脚本参数并成功退出（模拟 node 执行 npm-cli.js）
      writeFileSync(join(bin, 'node'), `#!/bin/sh\necho "node $@" >> ${JSON.stringify(nodeLog)}\nexit 0\n`);
      chmodSync(join(bin, 'node'), 0o755);
      const npmRoot = join(root, 'install');
      mkdirSync(npmRoot, { recursive: true });
      writeFileSync(join(npmRoot, 'package.json'), '{"name":"taskrelay","type":"module"}');
      writeFileSync(join(npmRoot, 'package-lock.json'), '{"lock":true}');
      mkdirSync(join(root, 'empty-path'), { recursive: true });
      const restore = stripPath(join(root, 'empty-path'));
      let r: { ok: boolean; error?: string };
      try {
        r = installDeps(npmRoot, { execPath: join(bin, 'node') });
      } finally {
        restore();
      }
      expect(r).toEqual({ ok: true });
      // env shebang 解析到 bin/node 并以 npm 脚本为参数执行（PATH 前置生效的直接证据）
      expect(readFileSync(nodeLog, 'utf8')).toContain(join(bin, 'npm'));
    },
  );
});

describe('buildDepsEnv（deps 子进程 PATH 增强——npm shebang 在受限 PATH 下解析 node 根治）', () => {
  it('PATH 首段 = execPath 目录（运行中 node 的目录必含 node）；原 PATH 条目保留在后', () => {
    const env = buildDepsEnv('/opt/custom/bin/node', 'linux', { PATH: '/usr/bin:/bin' });
    expect(env.PATH?.split(':')[0]).toBe('/opt/custom/bin');
    expect(env.PATH).toContain('/usr/bin');
    expect(env.PATH).toContain('/bin');
  });

  it('其余 env 键原样保留且不变更原对象（不可变）', () => {
    const base: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/home/x', CUSTOM: 'v' };
    const env = buildDepsEnv('/opt/bin/node', 'linux', base);
    expect(env.HOME).toBe('/home/x');
    expect(env.CUSTOM).toBe('v');
    expect(base.PATH).toBe('/usr/bin'); // 原对象未被 mutate
  });

  it('win32：分隔符 ";" 且键名沿用 base env 现有大小写（Path）', () => {
    const env = buildDepsEnv('C:\\node\\node.exe', 'win32', { Path: 'C:\\Windows' });
    expect(env.Path).toBe('C:\\node;C:\\Windows');
  });

  it('base 无 PATH → 仅前置目录（无尾随分隔符）', () => {
    const env = buildDepsEnv('/opt/bin/node', 'linux', {});
    expect(env.PATH).toBe('/opt/bin');
  });

  it('installDeps 三级阶梯共用同一 env 构造：每级 spawn opts.env.PATH 首段含 execPath 目录', () => {
    const bin = tmp();
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\n');
    const { spawn, calls } = recordingSpawn([1, 1, 0]); // 走到第三级（降级）验证阶梯全程带 env
    installDeps('/tmp/x', { spawnImpl: spawn, execPath: join(bin, 'node') });
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      const env = c.opts?.env as NodeJS.ProcessEnv | undefined;
      expect(env?.PATH?.split(':')[0]).toBe(bin);
    }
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

describe('performUpgrade（编排：换包 → lockfile 有变或 deps 标记不一致才装依赖 → 重启 → 报新版本）', () => {
  it('lock 无变且 deps 标记一致：跳过 npm ci；dist 换毕；重启尝试；版本上报 x.y.z+sha', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-same', 'old');
    mkStagedRoot(staged, 'lock-same', '0.2.0', 'a0ff2ca');
    mkDepsMarker(npmRoot, 'lock-same');
    const { spawn, calls } = recordingSpawn([0]);
    const r = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: spawn });
    expect(r.ok).toBe(true);
    expect(r.version).toBe('0.2.0+a0ff2ca');
    expect(r.restarted).toBe(true);
    // 无 npm ci（lock 与标记一致），只有 systemctl 重启
    expect(calls.every((c) => c.cmd === 'systemctl')).toBe(true);
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist', 'new-marker.txt'), 'utf8')).toBe('new');
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist.old', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(npmRoot, 'packages', 'shared', 'dist', 'new-marker.txt'), 'utf8')).toBe('new');
  });

  it('lock 无变但 deps 标记缺失/不匹配（失败重试/旧树）→ 必重装 npm ci 并写标记', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    // 旧安装树：lock 已同步为 staged 版（lockChanged=false）但标记缺失 —— 原实现会误跳装
    mkInstallRoot(npmRoot, 'lock-same', 'old');
    mkStagedRoot(staged, 'lock-same', '0.2.0');
    const spawn = recordingSpawn([0, 0]);
    const r = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: spawn.spawn });
    expect(r.ok).toBe(true);
    expect(spawn.calls.some((c) => c.args[0] === 'ci')).toBe(true);
    expect(depsUpToDate(npmRoot)).toBe(true);
    // 标记不匹配同样必装
    const root2 = tmp();
    const npmRoot2 = join(root2, 'install');
    const staged2 = join(root2, 'staged');
    mkdirSync(npmRoot2, { recursive: true });
    mkdirSync(staged2, { recursive: true });
    mkInstallRoot(npmRoot2, 'lock-same', 'old');
    mkStagedRoot(staged2, 'lock-same', '0.2.0');
    mkdirSync(join(npmRoot2, 'node_modules'), { recursive: true });
    writeFileSync(join(npmRoot2, 'node_modules', '.taskrelay-deps-lock'), 'stale-hash\n');
    const spawn2 = recordingSpawn([0, 0]);
    expect(performUpgrade(staged2, npmRoot2, { platform: 'linux', spawnImpl: spawn2.spawn }).ok).toBe(true);
    expect(spawn2.calls.some((c) => c.args[0] === 'ci')).toBe(true);
  });

  it('lock 有变：npm ci 被调用且成功 → ok + 标记写入新 lock 哈希', () => {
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
    expect(depsUpToDate(npmRoot)).toBe(true);
    expect(depsLockHash(npmRoot)).toBe(createHash('sha256').update('lock-new').digest('hex'));
  });

  it('deps 降级路径（--ignore-scripts）成功 → ok + 标记照常写入（core 对降级透明，幂等语义不变）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-old', 'old');
    mkStagedRoot(staged, 'lock-new', '0.2.0');
    const spawn = recordingSpawn([1, 1, 0]); // 主+回落失败 → 降级成功
    const r = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: spawn.spawn });
    expect(r.ok).toBe(true);
    expect(spawn.calls.some((c) => c.args.includes('--ignore-scripts'))).toBe(true);
    expect(depsUpToDate(npmRoot)).toBe(true); // 降级成功 = node_modules 按 lockfile 落位 → 标记写入
  });

  it('npm ci 三级皆败（含降级）→ ok=false stage=deps（换包已发生，dist.old 可回滚；标记不写）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-old', 'old');
    mkStagedRoot(staged, 'lock-new', '0.2.0');
    const bad = recordingSpawn([1, 1]);
    const rBad = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: bad.spawn });
    expect(rBad).toMatchObject({ ok: false, stage: 'deps', error: 'npm ci failed' });
    expect(depsUpToDate(npmRoot)).toBe(false);
    expect(readFileSync(join(npmRoot, 'packages', 'agent', 'dist.old', 'old-marker.txt'), 'utf8')).toBe('old');
  });

  it('deps 失败携带 npm 输出尾部（upgrade_failed 帧透传，UI 可见真实报错）', () => {
    const root = tmp();
    const npmRoot = join(root, 'install');
    const staged = join(root, 'staged');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(staged, { recursive: true });
    mkInstallRoot(npmRoot, 'lock-old', 'old');
    mkStagedRoot(staged, 'lock-new', '0.2.0');
    const spawn: SpawnLike = () => ({ status: 1, stderr: 'npm error code E404\nnot found' });
    const r = performUpgrade(staged, npmRoot, { platform: 'linux', spawnImpl: spawn });
    expect(r).toMatchObject({ ok: false, stage: 'deps' });
    expect(r.error).toContain('npm error code E404');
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
describe('readInstalledVersion（统一版本读取链：dist/version.json → 根 VERSION → agent package.json；根治①②）', () => {
  it('dist/version.json（含 sha）优先 → x.y.z+sha（VERSION/package.json 不越级）', () => {
    const root = tmp();
    mkInstallRoot(root, 'lock-x', 'old');
    writeFileSync(join(root, 'packages', 'agent', 'dist', 'version.json'), '{"version":"0.3.15","sha":"c19d379"}\n');
    writeFileSync(join(root, 'VERSION'), '9.9.9+shouldnotwin\n');
    writeFileSync(join(root, 'packages', 'agent', 'package.json'), '{"name":"@taskrelay/agent","version":"0.0.1"}\n');
    expect(readInstalledVersion(root)).toBe('0.3.15+c19d379');
  });

  it('无 version.json → 安装树根 VERSION 文件（x.y.z+sha 原样，安装/升级换包落盘）', () => {
    const root = tmp();
    mkInstallRoot(root, 'lock-x', 'old');
    writeFileSync(join(root, 'VERSION'), '0.3.15+c19d379\n');
    expect(readInstalledVersion(root)).toBe('0.3.15+c19d379');
  });

  it('VERSION 畸形 → 跳过；无 VERSION → agent package.json 裸核心版本（旧树回落，semver 判等忽略 +sha）', () => {
    const root = tmp();
    mkInstallRoot(root, 'lock-x', 'old');
    writeFileSync(join(root, 'VERSION'), 'garbage\n');
    writeFileSync(join(root, 'packages', 'agent', 'package.json'), '{"name":"@taskrelay/agent","version":"0.3.15"}\n');
    expect(readInstalledVersion(root)).toBe('0.3.15');
  });

  it('全部缺失 → undefined（不妄判不报错）', () => {
    expect(readInstalledVersion(tmp())).toBeUndefined();
  });
});

describe('performUpgradeCore VERSION 落盘（根治①：换包即落，hello/resume 自检统一读取源）', () => {
  it('staged 根 VERSION → 拷贝安装树根（与 dist/version.json 同源）', () => {
    const npmRoot = tmp();
    const stagedRoot = tmp();
    mkInstallRoot(npmRoot, 'lock-same', 'old');
    mkDepsMarker(npmRoot, 'lock-same'); // 标记一致 → 跳过 npm ci（spawnImpl 置败即暴露误触发）
    mkStagedRoot(stagedRoot, 'lock-same', '0.4.0', 'deadbeef');
    writeFileSync(join(stagedRoot, 'VERSION'), '0.4.0+deadbeef\n');
    const r = performUpgradeCore(stagedRoot, npmRoot, { spawnImpl: () => ({ status: 1 }) });
    expect(r.ok).toBe(true);
    expect(readFileSync(join(npmRoot, 'VERSION'), 'utf8').trim()).toBe('0.4.0+deadbeef');
    expect(r.version).toBe('0.4.0+deadbeef');
  });

  it('staged 无 VERSION（旧 tarball）→ 升级照常，不崩不写', () => {
    const npmRoot = tmp();
    const stagedRoot = tmp();
    mkInstallRoot(npmRoot, 'lock-same', 'old');
    mkDepsMarker(npmRoot, 'lock-same');
    mkStagedRoot(stagedRoot, 'lock-same', '0.4.0', 'deadbeef');
    const r = performUpgradeCore(stagedRoot, npmRoot, { spawnImpl: () => ({ status: 1 }) });
    expect(r.ok).toBe(true);
    expect(existsSync(join(npmRoot, 'VERSION'))).toBe(false);
  });
});
