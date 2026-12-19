import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureChanges, commitAndPush } from '../src/git.js';

let dir: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tr-git-'));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 't@b.co');
  git(dir, 'config', 'user.name', 't');
  writeFileSync(join(dir, 'a.txt'), 'v1');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'init');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('captureChanges（含 untracked 新文件）', () => {
  it('tracked 修改与 untracked 新文件都进 diff', async () => {
    writeFileSync(join(dir, 'a.txt'), 'v2');
    writeFileSync(join(dir, 'new-file.txt'), 'brand new');
    const snap = await captureChanges(dir);
    expect(snap).not.toBeNull();
    expect(snap!.diff).toContain('v2');
    expect(snap!.diff).toContain('new-file.txt');
    expect(snap!.diff).toContain('brand new');
  });

  it('非 git 目录返回 null', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'tr-plain-'));
    expect(await captureChanges(plain)).toBeNull();
    rmSync(plain, { recursive: true, force: true });
  });

  it('无变更时 diff 为空', async () => {
    const snap = await captureChanges(dir);
    expect(snap!.diff).toBe('');
  });
});

describe('commitAndPush', () => {
  it('有 remote 时提交并推送成功', async () => {
    const remote = mkdtempSync(join(tmpdir(), 'tr-remote-'));
    git(remote, 'init', '--bare', '-b', 'main');
    git(dir, 'remote', 'add', 'origin', remote);
    writeFileSync(join(dir, 'a.txt'), 'v3');
    const res = await commitAndPush(dir, 'taskrelay: T-1');
    expect(res.ok).toBe(true);
    expect(res.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(remote, 'log', '--oneline', 'main')).toContain('taskrelay: T-1');
    rmSync(remote, { recursive: true, force: true });
  });

  it('无 remote 时提交成功但推送失败留痕', async () => {
    writeFileSync(join(dir, 'a.txt'), 'v4');
    const res = await commitAndPush(dir, 'msg');
    expect(res.ok).toBe(false);
    expect(res.reason).toBeTruthy();
    expect(git(dir, 'log', '--oneline')).toContain('msg');
  });
});