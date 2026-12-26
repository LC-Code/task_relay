/**
 * 任务级 git worktree 隔离（T-114）——真 git 仓库 fixture（rollback.test.ts 同法）：
 * 切点=origin/<merge_branch>（fetch 后最新尖）/ 本地分支回退 / 分支缺失抛错 /
 * 重入清理（旧 worktree+旧分支）/ 删除与 prune / isWorktreePath 边界。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTaskWorktree,
  isWorktreePath,
  removeTaskWorktree,
  taskBranchName,
  worktreesRoot,
} from '../src/worktree.js';

const run = promisify(execFile);

let rootDir: string;

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'tr-worktree-'));
});
afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

/** fixture：bare origin + clone 工作区（main 分支；withCommit=false → origin 无引用） */
async function mkRepo(withCommit: boolean): Promise<{ origin: string; work: string; root: string }> {
  const dir = mkdtempSync(join(rootDir, 'repo-'));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  await run('git', ['init', '--bare', '-b', 'main', origin]);
  await run('git', ['clone', origin, work]);
  await run('git', ['config', 'user.email', 'taskrelay-test@local'], { cwd: work });
  await run('git', ['config', 'user.name', 'TaskRelay Test'], { cwd: work });
  if (withCommit) {
    writeFileSync(join(work, 'a.txt'), 'v1\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'base');
    await sh(work, 'push', '-u', 'origin', 'main');
  }
  return { origin, work, root: worktreesRoot(join(dir, 'confdir')) };
}

describe('createTaskWorktree（T-114 worktree 隔离）', () => {
  it('切点=origin/<merge_branch> 最新尖：分支 taskrelay/<task_id>、worktree 落自管根', async () => {
    const { work, root } = await mkRepo(true);
    const tip = (await sh(work, 'rev-parse', 'origin/main')).trim();
    mkdirSync(root, { recursive: true });

    const wt = await createTaskWorktree({ mainRepo: work, taskId: 'T-42', mergeBranch: 'main', root });

    expect(wt.path).toBe(join(root, 'T-42'));
    expect(wt.branch).toBe('taskrelay/T-42');
    expect(wt.cutPoint).toBe(tip);
    expect(existsSync(join(wt.path, 'a.txt'))).toBe(true);
    // worktree HEAD = 切点；当前分支 = 任务分支
    expect((await sh(wt.path, 'rev-parse', 'HEAD')).trim()).toBe(tip);
    expect((await sh(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()).toBe('taskrelay/T-42');
    // 主仓 worktree 注册表可见
    expect(await sh(work, 'worktree', 'list')).toContain(join(root, 'T-42'));
  });

  it('fetch 新鲜度：origin 前进后切点取新尖（兄弟任务成果经合并队列落库后天然可见）', async () => {
    const { work, root } = await mkRepo(true);
    mkdirSync(root, { recursive: true });
    const first = await createTaskWorktree({ mainRepo: work, taskId: 'T-1', mergeBranch: 'main', root });
    // 主仓推进 origin/main（模拟前序任务合并落地）
    writeFileSync(join(work, 'b.txt'), 'new\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'advance');
    await sh(work, 'push', 'origin', 'main');
    const newTip = (await sh(work, 'rev-parse', 'origin/main')).trim();

    const second = await createTaskWorktree({ mainRepo: work, taskId: 'T-2', mergeBranch: 'main', root });
    expect(second.cutPoint).toBe(newTip);
    expect(second.cutPoint).not.toBe(first.cutPoint);
    expect(existsSync(join(second.path, 'b.txt'))).toBe(true); // 新尖内容在 worktree 可见
  });

  it('origin/<merge_branch> 缺失 → 回退本地同名分支', async () => {
    const { work, root } = await mkRepo(false); // 有本地 main（无提交则无 main——先建一个本地提交不推送）
    writeFileSync(join(work, 'a.txt'), 'local\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'local-only');
    mkdirSync(root, { recursive: true });
    const localTip = (await sh(work, 'rev-parse', 'main')).trim();

    const wt = await createTaskWorktree({ mainRepo: work, taskId: 'T-3', mergeBranch: 'main', root });
    expect(wt.cutPoint).toBe(localTip);
  });

  it('切点均缺失（分支不存在）→ 抛错（调用方回退 ignored{already_running}）', async () => {
    const { work, root } = await mkRepo(true);
    mkdirSync(root, { recursive: true });
    await expect(
      createTaskWorktree({ mainRepo: work, taskId: 'T-4', mergeBranch: 'no-such-branch', root }),
    ).rejects.toThrow(/合入分支不可用/);
  });

  it('重入清理：同任务重复创建（requeue/重试）——旧 worktree（含脏变更）与旧分支先移除再重建', async () => {
    const { work, root } = await mkRepo(true);
    mkdirSync(root, { recursive: true });
    const first = await createTaskWorktree({ mainRepo: work, taskId: 'T-5', mergeBranch: 'main', root });
    // 脏变更 + 本地提交（上一轮尝试残留）
    writeFileSync(join(first.path, 'dirty.txt'), 'wip\n');
    await sh(first.path, 'add', '-A');
    await sh(first.path, 'commit', '-m', 'stale attempt');

    const second = await createTaskWorktree({ mainRepo: work, taskId: 'T-5', mergeBranch: 'main', root });

    expect(second.path).toBe(first.path);
    expect(existsSync(join(second.path, 'dirty.txt'))).toBe(false); // 旧 worktree 已移除重建
    expect((await sh(second.path, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()).toBe('taskrelay/T-5');
    expect((await sh(second.path, 'log', '--oneline')).trim().split('\n')).toHaveLength(1); // 旧提交不残留（分支已删重建）
  });
});

describe('removeTaskWorktree / 辅助', () => {
  it('删除 worktree：目录消失 + 主仓注册表 prune 干净', async () => {
    const { work, root } = await mkRepo(true);
    mkdirSync(root, { recursive: true });
    const wt = await createTaskWorktree({ mainRepo: work, taskId: 'T-6', mergeBranch: 'main', root });

    const removed = await removeTaskWorktree({ mainRepo: work, dir: wt.path });

    expect(removed).toBe(true);
    expect(existsSync(wt.path)).toBe(false);
    expect(await sh(work, 'worktree', 'list')).not.toContain(wt.path);
  });

  it('任务分支名与自管根/路径判别', () => {
    expect(taskBranchName('T-9')).toBe('taskrelay/T-9');
    const conf = '/home/u/.taskrelay';
    expect(worktreesRoot(conf)).toBe(join(conf, 'worktrees'));
    expect(isWorktreePath(conf, '/home/u/.taskrelay/worktrees/T-1')).toBe(true);
    expect(isWorktreePath(conf, '/home/u/.taskrelay/worktrees')).toBe(true); // 根本身
    expect(isWorktreePath(conf, '/home/u/proj')).toBe(false);
    expect(isWorktreePath(conf, '/home/u/.taskrelay/worktrees-evil/T-1')).toBe(false); // 前缀相近不误判
  });
});