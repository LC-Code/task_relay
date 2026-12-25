import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureBaseline, captureChanges, captureLiveDiff, commitAndPush, isNonFastForwardRejection } from '../src/git.js';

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

  it('内部 .taskrelay/ 工件不进快照（architecture：快照裁定排除 .taskrelay/）', async () => {
    mkdirSync(join(dir, '.taskrelay'), { recursive: true });
    writeFileSync(join(dir, '.taskrelay', 'workdir.lock'), '12345');
    writeFileSync(join(dir, 'new-file.txt'), 'brand new');
    const snap = await captureChanges(dir);
    expect(snap!.diff).toContain('new-file.txt');
    expect(snap!.diff).not.toContain('workdir.lock');
    expect(snap!.diff).not.toContain('.taskrelay');
  });
});

describe('基线裁定（captureBaseline → captureChanges(dir, baseline)）', () => {
  it('任务中由执行器提交的变更进 diff（回归：旧裁定 git diff HEAD 漏掉已提交变更）', async () => {
    // Arrange：执行前基线；任务把修改提交进 HEAD（工作树随之干净）
    const baseline = await captureBaseline(dir);
    expect(baseline).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(dir, 'a.txt'), 'v2-by-task');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'task change');
    // Act
    const snap = await captureChanges(dir, baseline);
    // Assert：已提交变更仍出现在成果 diff
    expect(snap!.diff).toContain('a.txt');
    expect(snap!.diff).toContain('v2-by-task');
  });

  it('执行前已有的未提交变更不进成果（回归：成果区显示工作区当前全部脏变更）', async () => {
    // Arrange：任务开始前工作区已脏（用户/其他会话 WIP）
    writeFileSync(join(dir, 'x.txt'), 'pre-existing-wip');
    const baseline = await captureBaseline(dir);
    // Act：任务只改 a.txt
    writeFileSync(join(dir, 'a.txt'), 'v2-by-task');
    const snap = await captureChanges(dir, baseline);
    // Assert：仅任务变更进 diff，既有 WIP 被排除
    expect(snap!.diff).toContain('v2-by-task');
    expect(snap!.diff).not.toContain('x.txt');
    expect(snap!.diff).not.toContain('pre-existing-wip');
  });

  it('untracked 新文件进 diff；基线时存在、任务中删除的 untracked 文件记删除', async () => {
    // Arrange
    writeFileSync(join(dir, 'scratch.txt'), 'temp-content');
    const baseline = await captureBaseline(dir); // scratch.txt（untracked）入基线树
    // Act：新增 untracked 文件；删除 scratch.txt
    writeFileSync(join(dir, 'new-file.txt'), 'brand new');
    rmSync(join(dir, 'scratch.txt'));
    const snap = await captureChanges(dir, baseline);
    // Assert
    expect(snap!.diff).toContain('new-file.txt');
    expect(snap!.diff).toContain('brand new');
    expect(snap!.diff).toContain('scratch.txt');
    expect(snap!.diff).toContain('-temp-content');
  });

  it('内部 .taskrelay/ 工件不进基线裁定', async () => {
    // Arrange
    const baseline = await captureBaseline(dir);
    // Act：任务期间 .taskrelay/ 内部工件出现（旧版锁文件落 workdir 场景）
    mkdirSync(join(dir, '.taskrelay'), { recursive: true });
    writeFileSync(join(dir, '.taskrelay', 'workdir.lock'), '12345');
    writeFileSync(join(dir, 'new-file.txt'), 'brand new');
    const snap = await captureChanges(dir, baseline);
    // Assert
    expect(snap!.diff).toContain('new-file.txt');
    expect(snap!.diff).not.toContain('.taskrelay');
    expect(snap!.diff).not.toContain('workdir.lock');
  });

  it('不触碰真实 index/工作树（临时索引快照），用毕清理', async () => {
    // Arrange：脏工作区（未暂存）
    writeFileSync(join(dir, 'a.txt'), 'dirty-wip');
    const before = git(dir, 'status', '--porcelain');
    // Act
    await captureBaseline(dir);
    // Assert：git 状态原样（未被 add/stash），.git 内无残留临时索引
    expect(git(dir, 'status', '--porcelain')).toBe(before);
    expect(before).toContain(' M a.txt');
    const gitDir = join(dir, '.git');
    expect(readdirSync(gitDir).filter((f) => f.startsWith('taskrelay-snap-'))).toEqual([]);
  });

  it('无变更时基线 diff 为空', async () => {
    const baseline = await captureBaseline(dir);
    const snap = await captureChanges(dir, baseline);
    expect(snap!.diff).toBe('');
  });

  it('非 git 目录返回 null；空仓库（无提交）也可用', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'tr-plain-'));
    expect(await captureBaseline(plain)).toBeNull();
    rmSync(plain, { recursive: true, force: true });

    const bare = mkdtempSync(join(tmpdir(), 'tr-bare-'));
    git(bare, 'init', '-b', 'main');
    git(bare, 'config', 'user.email', 't@b.co');
    git(bare, 'config', 'user.name', 't');
    const emptyBaseline = await captureBaseline(bare);
    expect(emptyBaseline).toMatch(/^[0-9a-f]{40}$/); // 空树
    writeFileSync(join(bare, 'f.txt'), 'hello');
    const snap = await captureChanges(bare, emptyBaseline);
    expect(snap!.diff).toContain('f.txt'); // 旧路径 git diff HEAD 在空仓库会 fatal
    rmSync(bare, { recursive: true, force: true });
  });

  it('未传基线 → 回退 legacy 裁定（git diff HEAD + untracked）', async () => {
    writeFileSync(join(dir, 'a.txt'), 'v2');
    writeFileSync(join(dir, 'new-file.txt'), 'brand new');
    const snap = await captureChanges(dir);
    expect(snap!.diff).toContain('v2');
    expect(snap!.diff).toContain('new-file.txt');
  });
});

describe('commitAndPush 远端领先自愈（多机共用 origin/main 竞态；git 2.34 实测分叉措辞为 fetch first）', () => {
  /** 双工作副本夹具：bare remote + dir 推基线 + clone 出「另一台机器」领先推进远端 */
  function remoteAheadFixture(otherFile: { name: string; content: string }): { remote: string; other: string } {
    const remote = mkdtempSync(join(tmpdir(), 'tr-remote-lead-'));
    git(remote, 'init', '--bare', '-b', 'main');
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'push', 'origin', 'HEAD');
    const other = mkdtempSync(join(tmpdir(), 'tr-other-lead-'));
    git(other, 'clone', remote, '.');
    git(other, 'config', 'user.email', 't@b.co');
    git(other, 'config', 'user.name', 't');
    writeFileSync(join(other, otherFile.name), otherFile.content);
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'remote-ahead');
    git(other, 'push', 'origin', 'HEAD');
    return { remote, other };
  }

  it('远端领先 + 本地新提交（不冲突）→ pull --rebase 一次自愈后推送成功', async () => {
    // Arrange：另一台机器已把远端 main 推进一个提交
    const { remote, other } = remoteAheadFixture({ name: 'b.txt', content: 'remote-ahead-change' });

    // Act：本机新提交（不同文件，不冲突）→ push 撞非快进拒绝 → 自动变基后推上
    writeFileSync(join(dir, 'c.txt'), 'local-change');
    const res = await commitAndPush(dir, 'taskrelay: T-68');

    // Assert：成功；远端拿到两台机器提交；返回 sha = 变基后真实远端 tip（非陈旧旧 sha）
    expect(res.ok).toBe(true);
    const remoteMain = git(remote, 'rev-parse', 'main').trim();
    expect(res.sha).toBe(remoteMain);
    const remoteLog = git(remote, 'log', '--oneline', 'main');
    expect(remoteLog).toContain('remote-ahead');
    expect(remoteLog).toContain('taskrelay: T-68');
    expect(git(dir, 'log', '--oneline')).toContain('remote-ahead'); // 变基把远端提交带入本地历史
    rmSync(other, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  });

  it('远端领先且同文件冲突 → 变基失败仍如实报 merge_conflict（不吞错）', async () => {
    // Arrange：另一台机器改了同文件 a.txt 并推进远端
    const { remote, other } = remoteAheadFixture({ name: 'a.txt', content: 'remote-conflict' });

    // Act：本机也改同一文件（内容不同）→ push 被拒后变基冲突
    writeFileSync(join(dir, 'a.txt'), 'local-conflict');
    const res = await commitAndPush(dir, 'taskrelay: T-68-conflict');

    // Assert：如实报 merge_conflict；远端未被污染（仍只到 remote-ahead）
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('merge_conflict');
    const remoteLog = git(remote, 'log', '--oneline', 'main');
    expect(remoteLog).toContain('remote-ahead');
    expect(remoteLog).not.toContain('taskrelay: T-68-conflict');
    rmSync(other, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  });
});

describe('isNonFastForwardRejection（非快进拒绝措辞判定）', () => {
  it('三种措辞全部命中', () => {
    expect(isNonFastForwardRejection(' ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs')).toBe(true);
    expect(isNonFastForwardRejection(' ! [rejected]        HEAD -> main (non-fast-forward)')).toBe(true);
    expect(isNonFastForwardRejection(' ! [rejected]        HEAD -> main (already exists)')).toBe(true);
  });

  it('服务端钩子拒绝（! [remote rejected]）与无关错误不命中（不误触变基重试）', () => {
    expect(isNonFastForwardRejection(' ! [remote rejected] HEAD -> main (protected branch hook declined)')).toBe(false);
    expect(isNonFastForwardRejection('remote: HTTP Basic: Access denied')).toBe(false);
    expect(isNonFastForwardRejection('fatal: could not read Username')).toBe(false);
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

  it('.taskrelay/ 内部工件（效果图截图等）不进自动提交（与快照裁定一致）', async () => {
    const remote = mkdtempSync(join(tmpdir(), 'tr-remote-ex-'));
    git(remote, 'init', '--bare', '-b', 'main');
    git(dir, 'remote', 'add', 'origin', remote);
    writeFileSync(join(dir, 'a.txt'), 'v5');
    mkdirSync(join(dir, '.taskrelay', 'screenshots'), { recursive: true });
    writeFileSync(join(dir, '.taskrelay', 'screenshots', 'ui.png'), 'fake-png-bytes');
    const res = await commitAndPush(dir, 'taskrelay: T-9');
    expect(res.ok).toBe(true);
    const files = git(dir, 'ls-tree', '-r', 'HEAD', '--name-only');
    expect(files).toContain('a.txt');
    expect(files).not.toContain('.taskrelay/screenshots/ui.png');
    rmSync(remote, { recursive: true, force: true });
  });
});

describe('仓库自身 .gitignore 已忽略 .taskrelay/（回归：git 2.34 对点名被忽略路径的 pathspec 报错退出 1）', () => {
  beforeEach(() => {
    writeFileSync(join(dir, '.gitignore'), '.taskrelay/\n');
    mkdirSync(join(dir, '.taskrelay', 'screenshots'), { recursive: true });
    writeFileSync(join(dir, '.taskrelay', 'screenshots', 'ui.png'), 'fake-png-bytes');
    git(dir, 'add', '.gitignore');
    git(dir, 'commit', '-m', 'ignore .taskrelay');
  });

  it('树干净（执行器已提交）时：add 不再失败，存量提交被推送，且不造空提交', async () => {
    // Arrange：执行器已把工作全部提交，只剩被忽略的 .taskrelay/ 与干净树
    const remote = mkdtempSync(join(tmpdir(), 'tr-remote-ig-'));
    git(remote, 'init', '--bare', '-b', 'main');
    git(dir, 'remote', 'add', 'origin', remote);

    // Act
    const res = await commitAndPush(dir, 'taskrelay: T-63');

    // Assert：推送成功、远端拿到执行器提交、本地未新增空提交
    expect(res.ok).toBe(true);
    expect(git(remote, 'log', '--oneline', 'main')).toContain('ignore .taskrelay');
    expect(git(dir, 'log', '-1', '--pretty=%s').trim()).toBe('ignore .taskrelay');
    rmSync(remote, { recursive: true, force: true });
  });

  it('快照不静默降级：captureBaseline 返回 tree 而非 null，内部工件不进成果', async () => {
    // Arrange：基线时刻树干净（只剩被忽略的 .taskrelay/）
    const base = await captureBaseline(dir);
    // 执行器改动（进成果）；.taskrelay/ 为内部工件（不进成果）
    writeFileSync(join(dir, 'executor-change.txt'), 'wip');

    // Act
    const snap = await captureChanges(dir, base);

    // Assert
    expect(base).toMatch(/^[0-9a-f]{40}$/);
    expect(snap!.diff).toContain('executor-change.txt');
    expect(snap!.diff).not.toContain('.taskrelay/screenshots/ui.png');
  });
});
describe('captureLiveDiff（T-79 乙执行中实时 diff，只读快照）', () => {
  it('工作区变更（含 untracked）相对基线进 live diff；真实 index/HEAD 不被触碰', async () => {
    const baseline = await captureBaseline(dir);
    writeFileSync(join(dir, 'a.txt'), 'live-v2');
    writeFileSync(join(dir, 'fresh.txt'), 'brand new');
    const diff = await captureLiveDiff(dir, baseline);
    expect(diff).toContain('a.txt');
    expect(diff).toContain('live-v2');
    expect(diff).toContain('fresh.txt');
    // 只读：真实 index 与 HEAD 不动（工作树状态不被快照破坏）
    expect(git(dir, 'status', '--porcelain')).toContain(' M a.txt');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(dir, 'rev-parse', 'HEAD'));
    // 复原后再取 → 空串（相对基线无差异）
    writeFileSync(join(dir, 'a.txt'), 'v1');
    rmSync(join(dir, 'fresh.txt'));
    expect(await captureLiveDiff(dir, baseline)).toBe('');
  });

  it('任务中已提交变更同样进 live diff（树对树口径，与成果裁定一致）', async () => {
    const baseline = await captureBaseline(dir);
    writeFileSync(join(dir, 'a.txt'), 'committed-by-task');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'task change');
    const diff = await captureLiveDiff(dir, baseline);
    expect(diff).toContain('committed-by-task');
  });

  it('无基线（null）→ null（零 live diff 行为）；非 git 目录 → null', async () => {
    expect(await captureLiveDiff(dir, null)).toBeNull();
    expect(await captureLiveDiff(dir, undefined)).toBeNull();
    const plain = mkdtempSync(join(tmpdir(), 'tr-plain-ld-'));
    expect(await captureLiveDiff(plain, 'deadbeef')).toBeNull();
    rmSync(plain, { recursive: true, force: true });
  });
});
