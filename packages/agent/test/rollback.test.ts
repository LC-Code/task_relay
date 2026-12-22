/**
 * 回滚核心模块（docs/agent-upgrade.md §7）——真 git 仓库 fixture（设计 §14 测试策略）：
 * 执行中提交 / 已推送提交（revert+push，绝不改写历史）/ 仅本地提交（reset）/ 脏 workdir /
 * 执行前既有 WIP 保留 / .taskrelay/ 排除（不变量 #7）/ 非 git 与基线缺失跳过语义。
 * 消费方视角：§9 看板取消并回滚 + §8 强制升级前置清理共用本模块。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureBaseline, captureBaselineCommit } from '../src/git.js';
import { rollbackTaskChanges } from '../src/rollback.js';

const run = promisify(execFile);

let rootDir: string;

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

async function shOk(cwd: string, ...args: string[]): Promise<boolean> {
  try {
    await run('git', args, { cwd });
    return true;
  } catch {
    return false;
  }
}

/** fixture：bare origin + clone 工作区（main 分支，user 身份本地化） */
interface Repo {
  origin: string;
  work: string;
}

async function mkRepo(withInitialCommit: boolean): Promise<Repo> {
  const dir = mkdtempSync(join(rootDir, 'repo-'));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  await run('git', ['init', '--bare', '-b', 'main', origin]);
  await run('git', ['clone', origin, work]);
  await run('git', ['config', 'user.email', 'taskrelay-test@local'], { cwd: work });
  await run('git', ['config', 'user.name', 'TaskRelay Test'], { cwd: work });
  if (withInitialCommit) {
    writeFileSync(join(work, 'a.txt'), 'v1\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'base');
    await sh(work, 'push', '-u', 'origin', 'main');
  }
  return { origin, work };
}

const read = (work: string, file: string): string => readFileSync(join(work, file), 'utf8');
const exists = (work: string, file: string): boolean => {
  try {
    readFileSync(join(work, file));
    return true;
  } catch {
    return false;
  }
};

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'tr-rollback-'));
});
afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

describe('未提交变更回滚（§7.1 工作树恢复至基线树）', () => {
  it('任务修改/新建文件 → 恢复至基线内容，新建文件删除，索引干净', async () => {
    const { work } = await mkRepo(true);
    const baselineTree = await captureBaseline(work);
    const baselineCommit = await captureBaselineCommit(work);
    // 任务模拟：改 a.txt + 新建文件（未提交）
    writeFileSync(join(work, 'a.txt'), 'v2-task\n');
    writeFileSync(join(work, 'task-new.txt'), 'task\n');

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(res.reverted).toBe(0);
    expect(read(work, 'a.txt')).toBe('v1\n');
    expect(exists(work, 'task-new.txt')).toBe(false);
    // 索引对齐 HEAD：无提交路径 → status 干净
    expect(await sh(work, 'status', '--porcelain')).toBe('');
    expect(res.summary).toContain('工作树恢复至执行前基线');
  });

  it('执行前既有 WIP（未跟踪文件 + 未暂存修改）在回滚后原样保留', async () => {
    const { work } = await mkRepo(true);
    // 执行前用户 WIP：未跟踪 wip.txt + a.txt 未暂存修改
    writeFileSync(join(work, 'wip.txt'), 'user-wip\n');
    writeFileSync(join(work, 'a.txt'), 'v1.5-wip\n');
    const baselineTree = await captureBaseline(work); // 树快照含 WIP（add -A 语义）
    const baselineCommit = await captureBaselineCommit(work);
    // 任务在 WIP 之上继续改（只提交自己的文件，WIP 留未提交）
    writeFileSync(join(work, 'a.txt'), 'v2-task\n');
    await sh(work, 'add', 'a.txt');
    await sh(work, 'commit', '-m', 'task only a.txt');

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(res.reverted).toBe(1);
    // WIP 由基线树重建：a.txt 回到 v1.5-wip（未暂存形态），wip.txt 仍在
    expect(read(work, 'a.txt')).toBe('v1.5-wip\n');
    expect(read(work, 'wip.txt')).toBe('user-wip\n');
    expect(await sh(work, 'status', '--porcelain')).toContain('a.txt'); // WIP 呈未暂存变更 ≈ 执行前状态
  });

  it('.taskrelay/ 内部工件不回滚（不变量 #7）：任务期间生成的截图保留', async () => {
    const { work } = await mkRepo(true);
    const baselineTree = await captureBaseline(work);
    const baselineCommit = await captureBaselineCommit(work);
    mkdirSync(join(work, '.taskrelay', 'screenshots'), { recursive: true });
    writeFileSync(join(work, '.taskrelay', 'screenshots', 'shot.png'), 'png-bytes');
    writeFileSync(join(work, 'a.txt'), 'v2-task\n');

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(read(work, 'a.txt')).toBe('v1\n');
    expect(read(work, '.taskrelay/screenshots/shot.png')).toBe('png-bytes'); // 保留
  });
});

describe('执行期间产生的提交（§7.2）', () => {
  it('已推送提交 → revert 后 push；历史不改写（原提交仍在远端）；工作区恢复基线', async () => {
    const { origin, work } = await mkRepo(true);
    const baselineTree = await captureBaseline(work);
    const baselineCommit = await captureBaselineCommit(work);
    // 任务模拟：提交并推送（auto-commit 先例路径）
    writeFileSync(join(work, 'a.txt'), 'v2-task\n');
    writeFileSync(join(work, 'task-new.txt'), 'task\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'taskrelay: T-99');
    const taskSha = (await sh(work, 'rev-parse', 'HEAD')).trim();
    await sh(work, 'push', 'origin', 'HEAD');

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(res.reverted).toBe(1);
    expect(res.localReset).toBe(false);
    expect(res.summary).toContain('revert 1 个已推送提交并 push');
    // 工作区恢复基线：a.txt=v1、task-new.txt 删除、索引干净
    expect(read(work, 'a.txt')).toBe('v1\n');
    expect(exists(work, 'task-new.txt')).toBe(false);
    expect(await sh(work, 'status', '--porcelain')).toBe('');
    // 历史未改写：原任务提交仍是历史成员（revert 提交叠在上面），本地=远端
    expect(await shOk(work, 'merge-base', '--is-ancestor', taskSha, 'HEAD')).toBe(true);
    const localHead = (await sh(work, 'rev-parse', 'HEAD')).trim();
    const remoteHead = (await sh(work, 'rev-parse', 'origin/main')).trim();
    expect(localHead).toBe(remoteHead); // revert 提交已推送
    // 远端历史含任务提交与 revert 提交（绝不改写历史）
    expect((await sh(work, 'branch', '-r', '--contains', taskSha)).trim()).toContain('origin/main');
    const log = await sh(work, 'log', '--format=%s', '-3');
    expect(log).toContain('taskrelay: T-99');
    expect(log).toContain('Revert');
  });

  it('仅本地提交（未推送）→ reset 至基线提交；HEAD 回退；工作区恢复', async () => {
    const { work } = await mkRepo(true);
    const baselineTree = await captureBaseline(work);
    const baselineCommit = await captureBaselineCommit(work);
    writeFileSync(join(work, 'a.txt'), 'v2-task\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'local task commit'); // 不 push

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(res.reverted).toBe(1);
    expect(res.localReset).toBe(true);
    expect(res.summary).toContain('reset 1 个仅本地提交至基线');
    expect((await sh(work, 'rev-parse', 'HEAD')).trim()).toBe(baselineCommit);
    expect(read(work, 'a.txt')).toBe('v1\n');
    expect(await sh(work, 'status', '--porcelain')).toBe('');
  });

  it('多个执行期间提交（部分推送形态按已推送处理）→ 全部 revert；顺序无关正确性', async () => {
    const { work } = await mkRepo(true);
    const baselineTree = await captureBaseline(work);
    const baselineCommit = await captureBaselineCommit(work);
    writeFileSync(join(work, 'a.txt'), 'v2\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'task c1');
    await sh(work, 'push', 'origin', 'HEAD');
    writeFileSync(join(work, 'b.txt'), 'b1\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'task c2'); // c2 未推送（混合形态）
    writeFileSync(join(work, 'a.txt'), 'v3\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'task c3');

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(res.reverted).toBe(3);
    expect(read(work, 'a.txt')).toBe('v1\n');
    expect(exists(work, 'b.txt')).toBe(false);
    expect(await sh(work, 'status', '--porcelain')).toBe('');
    // 本地=远端（revert 链已推送）；三个原提交全部保留在历史
    expect((await sh(work, 'rev-parse', 'HEAD')).trim()).toBe((await sh(work, 'rev-parse', 'origin/main')).trim());
    const count = (await sh(work, 'rev-list', `${baselineCommit}..HEAD`, '--count')).trim();
    expect(Number(count)).toBe(6); // 3 任务提交 + 3 revert 提交
  });

  it('执行期间无提交 → 仅工作树/索引恢复，HEAD 不动', async () => {
    const { work } = await mkRepo(true);
    const headBefore = (await sh(work, 'rev-parse', 'HEAD')).trim();
    const baselineTree = await captureBaseline(work);
    const baselineCommit = await captureBaselineCommit(work);
    writeFileSync(join(work, 'a.txt'), 'dirty\n');

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(res.reverted).toBe(0);
    expect(res.summary).toContain('执行期间无提交');
    expect((await sh(work, 'rev-parse', 'HEAD')).trim()).toBe(headBefore);
    expect(read(work, 'a.txt')).toBe('v1\n');
  });
});

describe('跳过与降级语义（§7 失败/跳过不抛出，调用方裁定）', () => {
  it('非 git 工作区 → skipped=not_git（非失败）', async () => {
    const dir = mkdtempSync(join(rootDir, 'nogit-'));
    const res = await rollbackTaskChanges({ workdir: dir, baselineTree: 'x'.repeat(40), baselineCommit: null });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe('not_git');
  });

  it('基线树缺失 → skipped=no_baseline（快照曾失败，无从恢复）', async () => {
    const { work } = await mkRepo(true);
    const res = await rollbackTaskChanges({ workdir: work, baselineTree: null, baselineCommit: null });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe('no_baseline');
  });

  it('基线提交未知（执行前空仓库，任务产生首提交）→ 工作区恢复 + 提交未处置注记', async () => {
    const { work } = await mkRepo(false); // 空仓库无提交
    writeFileSync(join(work, 'a.txt'), 'baseline-staged\n');
    const baselineTree = await captureBaseline(work); // add -A 快照：tree 非空
    const baselineCommit = await captureBaselineCommit(work); // 无 HEAD → null
    expect(baselineTree).toBeTruthy();
    expect(baselineCommit).toBeNull();
    // 任务产生首提交
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'first commit by task');
    writeFileSync(join(work, 'a.txt'), 'task-change\n');

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(res.summary).toContain('提交未处置');
    expect(read(work, 'a.txt')).toBe('baseline-staged\n'); // 工作树仍恢复基线内容
  });

  it('基线提交不可达（历史被任务重写）→ 提交未处置 + 工作树恢复（不妄动历史）', async () => {
    const { work } = await mkRepo(true);
    const baselineTree = await captureBaseline(work);
    const baselineCommit = await captureBaselineCommit(work);
    // 任务模拟历史重写：orphan 分支替换 main
    await run('git', ['checkout', '--orphan', 'tmp-new'], { cwd: work });
    rmSync(join(work, 'a.txt'), { force: true });
    writeFileSync(join(work, 'a.txt'), 'rewritten\n');
    await sh(work, 'add', '-A');
    await sh(work, 'commit', '-m', 'rewritten history');
    await sh(work, 'branch', '-D', 'main');
    await sh(work, 'branch', '-m', 'tmp-new', 'main');

    const res = await rollbackTaskChanges({ workdir: work, baselineTree, baselineCommit });

    expect(res.ok).toBe(true);
    expect(res.summary).toContain('提交未处置');
    expect(read(work, 'a.txt')).toBe('v1\n'); // 工作树按基线树恢复
  });
});