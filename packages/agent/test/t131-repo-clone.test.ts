/**
 * T-131 本地仓库弱校验与自动 clone（repo-clone.ts）：
 * 弱校验三连（目录存在/git 仓库/remote 归一匹配）警告不阻断；clone 主优先镜像回退、
 * 已是 git 仓库幂等跳过、存在非 git 不破坏现场。spawn 注入替身（不真跑 git）。
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureRepoCloned, remoteRepoKey, validateLocalRepo, type SpawnLike } from '../src/repo-clone.js';

/** 假 spawn：git rev-parse / git remote -v / git clone 按 cwd+args 路由 */
function fakeSpawn(opts: { exists: boolean; isGit?: boolean; remotes?: string[]; cloneFail?: Set<string> }): SpawnLike {
  return (cmd, args, spawnOpts) => {
    void cmd;
    if (args[0] === 'rev-parse') {
      return { status: opts.exists && opts.isGit !== false ? 0 : 128, stdout: opts.exists && opts.isGit !== false ? 'true\n' : '', stderr: '' };
    }
    if (args[0] === 'remote') {
      return { status: 0, stdout: (opts.remotes ?? []).map((r) => `origin\t${r} (fetch)`).join('\n') + '\n', stderr: '' };
    }
    if (args[0] === 'clone') {
      const url = args[2];
      if (opts.cloneFail?.has(url)) return { status: 128, stdout: '', stderr: `fatal: could not read from remote repository: ${url}` };
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
}

describe('remoteRepoKey 归一', () => {
  it('同仓库多协议写法归一到同一键', () => {
    expect(remoteRepoKey('git@github.com:LC-Code/task_relay.git')).toBe(remoteRepoKey('https://github.com/LC-Code/task_relay.git'));
    expect(remoteRepoKey('ssh://git@github.com/a/b.git')).toBe(remoteRepoKey('https://github.com/a/b'));
    expect(remoteRepoKey('https://gitee.com/a/b.git')).not.toBe(remoteRepoKey('https://github.com/a/b.git'));
  });
});

describe('validateLocalRepo 弱校验', () => {
  it('目录不存在 → 警告（派发将自动 clone），不抛错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const check = validateLocalRepo(join(dir, 'missing'), ['git@github.com:a/b.git'], fakeSpawn({ exists: false }));
    expect(check.exists).toBe(false);
    expect(check.warnings).toHaveLength(1);
    expect(check.warnings[0]).toContain('目录不存在');
  });

  it('目录存在但非 git 仓库 → 警告不阻断', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    writeFileSync(join(dir, 'README.md'), 'x');
    const check = validateLocalRepo(dir, ['git@github.com:a/b.git'], fakeSpawn({ exists: true, isGit: false }));
    expect(check.exists).toBe(true);
    expect(check.is_git).toBe(false);
    expect(check.warnings.some((w) => w.includes('不是 git 仓库'))).toBe(true);
  });

  it('git 仓库且 remote 与清单归一匹配 → 零警告', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const check = validateLocalRepo(dir, ['https://github.com/a/b.git'], fakeSpawn({ exists: true, isGit: true, remotes: ['git@github.com:a/b.git'] }));
    expect(check.remote_match).toBe(true);
    expect(check.warnings).toHaveLength(0);
  });

  it('remote 与清单不匹配 → 仅警告（remote_match false 不阻断）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const check = validateLocalRepo(dir, ['https://github.com/a/b.git'], fakeSpawn({ exists: true, isGit: true, remotes: ['git@gitee.com:other/repo.git'] }));
    expect(check.remote_match).toBe(false);
    expect(check.warnings.some((w) => w.includes('不匹配'))).toBe(true);
  });

  it('清单为空 → 无从匹配不报警告（弱校验不误伤未登记清单的项目）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const check = validateLocalRepo(dir, [], fakeSpawn({ exists: true, isGit: true }));
    expect(check.remote_match).toBe(false);
    expect(check.warnings).toHaveLength(0);
  });
});

describe('ensureRepoCloned', () => {
  it('已是 git 仓库 → 幂等跳过（不碰本地更改）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const res = ensureRepoCloned(dir, ['git@github.com:a/b.git'], fakeSpawn({ exists: true, isGit: true }));
    expect(res.ok).toBe(true);
    expect(res.cloned_from).toBeUndefined();
  });

  it('存在但非 git → 报错不破坏现场', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    mkdirSync(join(dir, 'notgit'));
    const res = ensureRepoCloned(join(dir, 'notgit'), ['git@github.com:a/b.git'], fakeSpawn({ exists: true, isGit: false }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('不是 git 仓库');
  });

  it('缺失 → 主地址优先 clone 成功', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const target = join(dir, 'nested', 'repo');
    const res = ensureRepoCloned(target, ['git@github.com:a/b.git', 'https://gitee.com/a/b.git'], fakeSpawn({ exists: false }));
    expect(res.ok).toBe(true);
    expect(res.cloned_from).toBe('git@github.com:a/b.git');
  });

  it('主地址失败 → 按序回退镜像成功', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const target = join(dir, 'repo');
    const res = ensureRepoCloned(target, ['git@github.com:a/b.git', 'https://gitee.com/a/b.git'], fakeSpawn({ exists: false, cloneFail: new Set(['git@github.com:a/b.git']) }));
    expect(res.ok).toBe(true);
    expect(res.cloned_from).toBe('https://gitee.com/a/b.git');
  });

  it('主+镜像全失败 → 报错带逐源失败摘要', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const target = join(dir, 'repo');
    const res = ensureRepoCloned(target, ['git@github.com:a/b.git', 'https://gitee.com/a/b.git'], fakeSpawn({ exists: false, cloneFail: new Set(['git@github.com:a/b.git', 'https://gitee.com/a/b.git']) }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('clone 失败');
    expect(existsSync(target)).toBe(false);
  });

  it('清单为空且目录缺失 → 报错无源', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-rc-'));
    const res = ensureRepoCloned(join(dir, 'repo'), [], fakeSpawn({ exists: false }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('未登记远程地址清单');
  });

  it('workdir 空串 → 报错', () => {
    const res = ensureRepoCloned('  ', ['git@github.com:a/b.git'], fakeSpawn({ exists: false }));
    expect(res.ok).toBe(false);
  });
});