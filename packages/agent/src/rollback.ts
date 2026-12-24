import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isNonFastForwardRejection } from './git.js';

const run = promisify(execFile);

/**
 * 回滚核心模块（docs/agent-upgrade.md §7，两个消费方共享）：
 * - §9 看板「取消并回滚」：用户主动取消在跑/待确认任务时恢复工作区至执行前状态；
 * - §8 强制升级：升级前置清理（中断在跑 executor 后逐任务回滚，回滚失败中止升级）。
 *
 * 输入：workdir + 该任务执行前基线（git.ts captureBaseline 树快照 + captureBaselineCommit HEAD 锚点）。
 * 步骤：
 * 1. 执行期间产生的提交（B..HEAD）：已被推送 → `git revert` 相关提交后 push（**绝不改写历史**）；
 *    仅本地 → `git reset --hard` 至基线提交；
 * 2. 未提交变更：工作树恢复至基线树（临时索引 read-tree + checkout-index；基线外新文件删除，
 *    `.taskrelay/` 排除出回滚范围——不变量 #7，与快照裁定一致）；
 * 3. 索引对齐：`git reset -q`（mixed → index=HEAD），执行前既有 WIP 以未暂存变更形态保留。
 *
 * 失败语义（§7.4）：报 ok=false + stage + 原因，由调用方决定后续——强制升级：中止升级（旧代码继续跑）；
 * 看板：任务已取消，回滚失败浮出人工介入（结果写任务线程事件）。
 * 跳过语义（非失败）：not_git（工作区非 git 仓库）/ no_baseline（基线快照缺失）——无从恢复，如实上报。
 */

export interface RollbackInput {
  workdir: string;
  /** 执行前基线树 sha（git.ts captureBaseline）；null → 跳过（no_baseline） */
  baselineTree: string | null;
  /** 执行前基线提交 sha（git.ts captureBaselineCommit，与基线树同时刻 HEAD）；null → 提交不回滚（仅工作区恢复） */
  baselineCommit: string | null;
}

export type RollbackSkip = 'not_git' | 'no_baseline';
export type RollbackStage = 'commits' | 'push' | 'restore';

export interface RollbackResult {
  ok: boolean;
  /** 跳过原因（ok=true）：not_git=非 git 仓库；no_baseline=基线快照缺失 */
  skipped?: RollbackSkip;
  /** 失败阶段（ok=false）：commits=提交处置（revert/reset）失败；push=revert 后推送失败；restore=工作树恢复失败 */
  stage?: RollbackStage;
  error?: string;
  /** 人读摘要（写入任务线程事件 + 日志；成功/失败均携带） */
  summary: string;
  /** 处置的执行期间提交数（revert 或 reset） */
  reverted: number;
  /** true = 仅本地提交被 reset（历史未新增 revert 提交） */
  localReset: boolean;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** rev-list 任务提交数上限：超限按「已推送」处理（revert 路径永不破坏历史，安全缺省） */
const PUSHED_SCAN_MAX = 50;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** 自定义 env 的 git 调用（GIT_INDEX_FILE 临时索引用，与 git.ts worktreeTree 同法） */
async function gitWithEnv(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, env });
  return stdout;
}

/** 退出码 0 判定（merge-base --is-ancestor / cat-file -e 等布尔查询） */
async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await run('git', args, { cwd, maxBuffer: 1024 * 1024 });
    return true;
  } catch {
    return false;
  }
}

/** 任务提交是否已被推送：任一提交存在于远端跟踪分支（branch -r --contains）。
 *  提交数超上限 → 按已推送处理（revert 安全缺省）；无 remote → 空输出 = 仅本地。 */
async function anyCommitPushed(workdir: string, taskCommits: string[]): Promise<boolean> {
  if (taskCommits.length > PUSHED_SCAN_MAX) return true;
  for (const sha of taskCommits) {
    const out = (await git(workdir, ['branch', '-r', '--contains', sha])).trim();
    if (out.length > 0) return true;
  }
  return false;
}

/** revert 提交后推送（3 次重试，非快进拒绝（远端领先措辞族）→ pull --rebase 后续推——与
 *  commitAndPush 同构（判定经 git.ts 单一事实源）；rebase 对象是本次新建的 revert
 *  提交，不改写任何已推送历史） */
async function pushReverts(workdir: string): Promise<{ ok: boolean; reason?: string }> {
  let lastMsg = 'push_failed';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await git(workdir, ['push', 'origin', 'HEAD']);
      return { ok: true };
    } catch (err) {
      const msg = errText(err);
      lastMsg = msg;
      if (isNonFastForwardRejection(msg)) {
        try {
          await git(workdir, ['pull', '--rebase', 'origin', 'HEAD']);
          continue;
        } catch {
          return { ok: false, reason: 'merge_conflict' };
        }
      }
    }
  }
  return { ok: false, reason: lastMsg };
}

/** 工作树恢复至基线树：临时索引 read-tree → checkout-index -a -f（覆盖基线内全部路径）→
 *  基线外新文件（相对临时索引 untracked，ignored 排除）逐个删除；`.taskrelay/` 一律不动（不变量 #7）。
 *  临时索引落 .git 内随用随删（git.ts worktreeTree 同法，不触碰真实 index/HEAD/工作树语义）。 */
async function restoreWorktree(workdir: string, baselineTree: string): Promise<void> {
  const gitDir = (await git(workdir, ['rev-parse', '--absolute-git-dir'])).trim();
  const idxPath = join(gitDir, `taskrelay-rb-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const env = { ...process.env, GIT_INDEX_FILE: idxPath };
  try {
    await gitWithEnv(workdir, ['read-tree', baselineTree], env);
    await gitWithEnv(workdir, ['checkout-index', '-a', '-f'], env);
    const others = await gitWithEnv(workdir, ['ls-files', '--others', '--exclude-standard'], env);
    for (const file of others.split('\n').filter((f) => f.length > 0)) {
      if (file.startsWith('.taskrelay/')) continue; // 内部工件（截图等）不回滚
      try {
        unlinkSync(join(workdir, file));
      } catch {
        /* 已消失/目录等：忽略（best-effort 清理） */
      }
    }
  } finally {
    try {
      unlinkSync(idxPath);
    } catch {
      /* ignore */
    }
  }
}

/** 回滚主入口（best-effort 语义见模块头注释；任何失败如实上报不抛出） */
export async function rollbackTaskChanges(input: RollbackInput): Promise<RollbackResult> {
  const { workdir, baselineTree, baselineCommit } = input;
  try {
    await git(workdir, ['rev-parse', '--git-dir']);
  } catch {
    return { ok: true, skipped: 'not_git', summary: '跳过回滚：工作区非 git 仓库，无更改可恢复', reverted: 0, localReset: false };
  }
  if (!baselineTree) {
    return { ok: true, skipped: 'no_baseline', summary: '跳过回滚：执行前基线快照缺失（快照曾失败），无从恢复', reverted: 0, localReset: false };
  }

  /* 1. 执行期间产生的提交处置（B..HEAD）。
   * 顺序裁定：revert/reset 前可安全摧毁未提交残留——残留（任务变更 + 执行前既有 WIP）
   * 全部由步骤 2 的基线树恢复重建（baselineTree 快照含执行前 WIP，不变量：恢复=精确前状态）。
   * revert 需干净索引（sequencer 拒绝 dirty index），故已推送路径先 reset --hard HEAD 清残留。 */
  let reverted = 0;
  let localReset = false;
  let commitNote = '';
  if (baselineCommit && (await gitOk(workdir, ['cat-file', '-e', `${baselineCommit}^{commit}`]))) {
    if (await gitOk(workdir, ['merge-base', '--is-ancestor', baselineCommit, 'HEAD'])) {
      const taskCommits = (await git(workdir, ['rev-list', `${baselineCommit}..HEAD`])).split('\n').filter((s) => s.length > 0);
      if (taskCommits.length > 0) {
        if (await anyCommitPushed(workdir, taskCommits)) {
          // 已推送 → revert 后 push（绝不改写历史：基线提交及其后代全部保留在历史中）
          try {
            await git(workdir, ['reset', '--hard', 'HEAD']);
            await git(workdir, ['revert', '--no-edit', `${baselineCommit}..HEAD`]);
          } catch (err) {
            return { ok: false, stage: 'commits', error: `revert failed: ${errText(err)}`, summary: '回滚失败：revert 执行期间提交未成功', reverted: 0, localReset: false };
          }
          reverted = taskCommits.length;
          const pushRes = await pushReverts(workdir);
          if (!pushRes.ok) {
            return {
              ok: false,
              stage: 'push',
              error: `push reverted commits failed: ${pushRes.reason ?? 'unknown'}`,
              summary: `回滚失败：已 revert ${reverted} 个提交但推送未成功（revert 提交留在本地），需人工介入`,
              reverted,
              localReset: false,
            };
          }
        } else {
          // 仅本地 → reset 至基线提交（无任何远端副本，reset 不构成历史改写）
          try {
            await git(workdir, ['reset', '--hard', baselineCommit]);
          } catch (err) {
            return { ok: false, stage: 'commits', error: `reset failed: ${errText(err)}`, summary: '回滚失败：reset 至基线提交未成功', reverted: 0, localReset: false };
          }
          reverted = taskCommits.length;
          localReset = true;
        }
      } else {
        commitNote = '执行期间无提交';
      }
    } else {
      commitNote = '基线提交不在当前历史中（历史曾变基/重写），提交未处置';
    }
  } else if (baselineCommit) {
    commitNote = '基线提交已不可达（历史曾重写），提交未处置';
  } else {
    commitNote = '基线提交未知（执行前仓库无提交），提交未处置';
  }

  /* 2. 工作树恢复至基线树 + 3. 索引对齐（mixed reset → index=HEAD；执行前 WIP 以未暂存形态保留） */
  try {
    await restoreWorktree(workdir, baselineTree);
    await git(workdir, ['reset', '-q']);
  } catch (err) {
    return { ok: false, stage: 'restore', error: errText(err), summary: '回滚失败：工作树恢复至基线树未成功', reverted, localReset };
  }

  const parts: string[] = [];
  if (commitNote) parts.push(commitNote);
  if (reverted > 0) parts.push(localReset ? `reset ${reverted} 个仅本地提交至基线` : `revert ${reverted} 个已推送提交并 push（历史未改写）`);
  const summary = `已回滚：${parts.length > 0 ? `${parts.join('；')}；` : ''}工作树恢复至执行前基线（.taskrelay/ 保留）`;
  return { ok: true, summary, reverted, localReset };
}