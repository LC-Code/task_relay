import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

const run = promisify(execFile);

/**
 * 任务级 git worktree 隔离（T-114 单 Agent 多任务并行）：
 * 主仓 workdir 锁被占（同项目并发任务）时不再拒收，改为从 `origin/<merge_branch>`
 * （切点=落点单主干：合入分支即工作主干，兄弟任务成果经合并队列落库后天然可见）
 * 切出独立 worktree 到自管根 `<confDir>/worktrees/<task_id>`，任务分支 `taskrelay/<task_id>`。
 *
 * 自管根原则与 locks/task-inputs 一致（queue.ts 注释）：不写入项目 workdir——避免污染
 * 用户 git status 与任务快照裁定。worktree 生命周期由 cli.ts 终态清理驱动（合并成功/
 * 取消+回滚完成即删；question 等待、合并耗尽人工兜底、fail/取消不回滚保留变更供查验）。
 */

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** worktree 自管根（confDir/worktrees；测试可注入临时目录） */
export function worktreesRoot(confDir: string): string {
  return join(confDir, 'worktrees');
}

/** 路径是否归属 worktree 自管根（边界检查：根目录本身或其子路径；跨重启持久化 workdir 判别用） */
export function isWorktreePath(confDir: string, dir: string): boolean {
  const root = resolve(worktreesRoot(confDir));
  const d = resolve(dir);
  return d === root || d.startsWith(root + sep);
}

/** 任务分支名（独立分支避免并行直推合入分支互撞；落地经合并队列 ff 推送） */
export function taskBranchName(taskId: string): string {
  return `taskrelay/${taskId}`;
}

export interface WorktreeSetupResult {
  /** worktree 路径（执行 cwd） */
  path: string;
  /** 任务分支名 taskrelay/<task_id> */
  branch: string;
  /** 切点 commit sha（origin/<merge_branch> 或本地回退） */
  cutPoint: string;
}

/**
 * 切点解析：`origin/<mergeBranch>` → 本地 `<mergeBranch>` 分支（远端缺失/无 origin 回退）→
 * 均缺失抛错（调用方回退 ignored{already_running}，hub 任务①兜底 requeue）。
 * fetch 为 best-effort：网络失败退用既有本地远端引用（合并队列 push 被拒循环会再 fetch 自愈）。
 */
async function resolveCutPoint(mainRepo: string, mergeBranch: string): Promise<string> {
  try {
    await git(mainRepo, ['fetch', 'origin', mergeBranch]);
  } catch {
    /* 离线/远端缺失：退用本地引用 */
  }
  for (const ref of [`origin/${mergeBranch}`, mergeBranch]) {
    try {
      const sha = (await git(mainRepo, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
      if (sha.length > 0) return sha;
    } catch {
      /* 该引用不存在，试下一个 */
    }
  }
  throw new Error(`合入分支不可用：origin/${mergeBranch} 与本地 ${mergeBranch} 均不存在`);
}

/**
 * 建任务 worktree（主仓锁被占时的并行执行环境）。重入安全（requeue/重试场景）：
 * 旧 worktree 目录先移除（git worktree remove --force，失败退 rm -rf）、旧任务分支先删
 * （上一轮尝试残留；requeue=重新执行，旧分支无保留价值——合并耗尽人工兜底场景任务不会
 * 重跑同 id，分支残留由本清理兜底）。
 */
export async function createTaskWorktree(input: {
  mainRepo: string;
  taskId: string;
  mergeBranch: string;
  /** worktree 自管根（缺省 worktreesRoot(<confDir>)；测试注入临时目录） */
  root: string;
}): Promise<WorktreeSetupResult> {
  const { mainRepo, taskId, mergeBranch, root } = input;
  const branch = taskBranchName(taskId);
  const dir = join(root, taskId);
  const cutPoint = await resolveCutPoint(mainRepo, mergeBranch);
  if (existsSync(dir)) {
    try {
      await git(mainRepo, ['worktree', 'remove', '--force', dir]);
    } catch {
      await rm(dir, { recursive: true, force: true });
    }
  }
  try {
    await git(mainRepo, ['branch', '-D', branch]);
  } catch {
    /* 分支不存在（首次） */
  }
  await git(mainRepo, ['worktree', 'add', '-b', branch, dir, cutPoint]);
  return { path: dir, branch, cutPoint };
}

/**
 * 删任务 worktree（best-effort）：git worktree remove --force 失败退 rm -rf + prune
 * （prune 清理主仓 .git/worktrees 下的陈旧管理条目）。返回是否清理成功（失败仅日志）。
 */
export async function removeTaskWorktree(input: { mainRepo: string; dir: string }): Promise<boolean> {
  const { mainRepo, dir } = input;
  try {
    await git(mainRepo, ['worktree', 'remove', '--force', dir]);
    return true;
  } catch {
    try {
      await rm(dir, { recursive: true, force: true });
      await git(mainRepo, ['worktree', 'prune']).catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  }
}