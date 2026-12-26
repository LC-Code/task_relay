import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';

const run = promisify(execFile);

/**
 * 变更捕获与自动提交推送（PRD F6 / architecture §5 快照裁定）：
 * - 基线裁定（主路径）：执行前 captureBaseline 把工作区快照成 tree 对象（临时索引，
 *   不触碰工作树/真实 index/HEAD）；执行后 captureChanges(workdir, baseline) 做
 *   基线树→工作区树的 diff——任务中已提交的变更、未提交变更、untracked 文件全部进
 *   成果 diff，而执行前既有的未提交变更（用户 WIP 等）不进成果。
 * - legacy 裁定（回退）：无基线（快照失败/旧调用方）时退回 git diff HEAD + untracked。
 * - commitAndPush 提交并推送（3 次重试，非快进拒绝 → pull --rebase 自愈后重推）。
 */

export interface ChangeSnapshot {
  diff: string;
  commits: Array<{ sha: string; message: string }>;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** 自定义 env 的 git 调用（GIT_INDEX_FILE 临时索引快照用） */
async function gitWithEnv(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, env });
  return stdout;
}

/** diff --no-index 有差异时退出码 1 但 stdout 含 diff——需捕获 stdout */
async function gitSafe(cwd: string, args: string[]): Promise<string> {
  try {
    return await git(cwd, args);
  } catch (err) {
    const e = err as { stdout?: string; code?: number };
    if (typeof e.stdout === 'string') return e.stdout;
    return '';
  }
}

/**
 * 非快进推送拒绝的识别特征：多机共用 origin/main 竞态下远端领先时，git 措辞随版本/形态
 * 而异——2.34 实测分叉场景报 `(fetch first)`（另有 `(non-fast-forward)`），故三者任一
 * 命中即视为可 pull --rebase 自愈。`! [rejected]` 是该拒绝族客户端标记的共同前缀；
 * 服务端钩子拒绝是 `! [remote rejected]`（不同串、不命中——3 次重试后原样上报）。
 */
const NON_FAST_FORWARD_HINTS = ['non-fast-forward', 'fetch first', '! [rejected]'] as const;

/** push 错误文本是否为非快进拒绝（远端领先，可 pull --rebase 自愈；rollback.ts 同构复用） */
export function isNonFastForwardRejection(msg: string): boolean {
  return NON_FAST_FORWARD_HINTS.some((hint) => msg.includes(hint));
}

/** HEAD sha（best-effort；无 HEAD/非 git 目录返回 undefined） */
export async function headSha(workdir: string): Promise<string | undefined> {
  try {
    const sha = (await git(workdir, ['rev-parse', 'HEAD'])).trim();
    return sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 全量暂存并排除 .taskrelay/ 内部工件（architecture §5，快照与自动提交共用）。
 * 仓库 .gitignore 已忽略 .taskrelay 时走普通 `add -A`（忽略语义天然排除）——
 * git（如 2.34.1）对「pathspec 显式点名了被忽略路径」会报错退出 1，exclude
 * 魔法也绕不开；仅在未忽略的仓库（外来项目）才追加 exclude pathspec 作安全网。
 */
async function stageAllExcludingTaskrelay(cwd: string, env?: NodeJS.ProcessEnv): Promise<void> {
  let ignored = false;
  try {
    await git(cwd, ['check-ignore', '-q', '.taskrelay']); // 退出 0 = 命中忽略规则
    ignored = true;
  } catch {
    ignored = false;
  }
  const args = ignored ? ['add', '-A', '--', '.'] : ['add', '-A', '--', '.', ':(exclude).taskrelay'];
  if (env) await gitWithEnv(cwd, args, env);
  else await git(cwd, args);
}

/**
 * 工作区状态 → git tree 对象 sha：临时索引（GIT_INDEX_FILE 落 .git 内，随用随删）
 * add -A + write-tree；不含 ignored 文件（.gitignore 语义），排除 .taskrelay/
 * （architecture §5 快照裁定）。非 git 目录/失败返回 null，由调用方降级。
 */
async function worktreeTree(workdir: string): Promise<string | null> {
  let gitDir: string;
  try {
    gitDir = (await git(workdir, ['rev-parse', '--absolute-git-dir'])).trim();
  } catch {
    return null;
  }
  const idxPath = join(gitDir, `taskrelay-snap-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const env = { ...process.env, GIT_INDEX_FILE: idxPath };
  try {
    await stageAllExcludingTaskrelay(workdir, env);
    const tree = (await gitWithEnv(workdir, ['write-tree'], env)).trim();
    return tree.length > 0 ? tree : null;
  } catch {
    return null;
  } finally {
    try {
      unlinkSync(idxPath);
    } catch {
      /* ignore */
    }
  }
}

/** 执行前基线快照（architecture §5）：工作区状态 → tree sha；best-effort，失败返回 null */
export async function captureBaseline(workdir: string): Promise<string | null> {
  try {
    await git(workdir, ['rev-parse', '--git-dir']);
  } catch {
    return null; // 非 git 目录
  }
  return worktreeTree(workdir);
}

/**
 * 执行前基线提交（docs/agent-upgrade.md §7 回滚锚点）：与 captureBaseline 同时刻的 HEAD。
 * 回滚需要它界定「执行期间产生的提交」（B..HEAD）：仅本地 → reset 至基线；已推送 → revert 后 push。
 * 空仓库（无 HEAD）/非 git 目录/失败 → null（回滚降级：仅工作区恢复，提交不回滚）。
 */
export async function captureBaselineCommit(workdir: string): Promise<string | null> {
  try {
    const sha = (await git(workdir, ['rev-parse', 'HEAD'])).trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

/**
 * 执行后变更快照。传入 baselineTree 时按「基线树 → 当前工作区树」裁定（成果=任务
 * 进行期间的变更）；否则回退 legacy：git diff HEAD + untracked 内容以 /dev/null 对比。
 */
export async function captureChanges(workdir: string, baselineTree?: string | null): Promise<ChangeSnapshot | null> {
  try {
    await git(workdir, ['rev-parse', '--git-dir']);
  } catch {
    return null; // 非 git 目录
  }
  let diff: string;
  if (baselineTree) {
    const finalTree = await worktreeTree(workdir);
    // 终态快照失败 → 空 diff（宁可缺成果也不回退 legacy 把既有 WIP 混入）
    diff = finalTree ? await gitSafe(workdir, ['diff', baselineTree, finalTree]) : '';
  } else {
    const tracked = await gitSafe(workdir, ['diff', 'HEAD']); // 空仓库无 HEAD 时降级空串而非 reject
    const untrackedList = await git(workdir, ['ls-files', '--others', '--exclude-standard']);
    let untrackedDiff = '';
    // 快照裁定排除 .taskrelay/（architecture §5）：TaskRelay 内部工件（历史版本锁文件等）不进成果快照
    for (const file of untrackedList.split('\n').filter((f) => f.length > 0 && !f.startsWith('.taskrelay/'))) {
      untrackedDiff += await gitSafe(workdir, ['diff', '--no-index', '--', '/dev/null', file]);
    }
    diff = `${tracked}${untrackedDiff}`;
  }
  return { diff, commits: [] };
}

/**
 * 执行中实时 diff 快照（T-79 乙，只读）：当前工作区树 → 与执行前基线树的 unified diff。
 * 复用临时索引快照机制（GIT_INDEX_FILE 独立路径，不触碰真实 index/HEAD/工作树——执行器
 * 并发安全：仅向 .git/objects 追加不可变对象）；含 untracked 新文件（add -A 语义，与
 * captureChanges 成果裁定同口径）。无基线/快照失败 → null（调用方零 live diff 行为）。
 */
export async function captureLiveDiff(workdir: string, baselineTree: string | null | undefined): Promise<string | null> {
  if (!baselineTree) return null;
  try {
    await git(workdir, ['rev-parse', '--git-dir']);
  } catch {
    return null; // 非 git 目录
  }
  const finalTree = await worktreeTree(workdir);
  if (!finalTree) return '';
  return gitSafe(workdir, ['diff', baselineTree, finalTree]);
}

/**
 * 集成提交（T-114 合并队列共用）：全量暂存（排除 .taskrelay/）并提交；执行器已自行提交
 * （树干净）→ nothing to commit 不是失败，ok=true。与快照裁定同口径（不变量 #7）。
 */
export async function commitPendingChanges(cwd: string, message: string): Promise<{ ok: boolean; reason?: string }> {
  try {
    await stageAllExcludingTaskrelay(cwd);
    try {
      await git(cwd, ['commit', '-m', message]);
    } catch (err) {
      // 注意该提示在 git 的 stdout（退出码 1），execFile 的 message 里没有，需拼 stdout/stderr。
      const e = err as { message?: string; stdout?: string; stderr?: string };
      const detail = `${e.message ?? ''}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`;
      if (!detail.includes('nothing to commit')) throw err;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** 执行后提交并推送（best-effort；冲突/权限拒绝停止并留痕由调用方记录线程） */
export async function commitAndPush(workdir: string, message: string): Promise<{ ok: boolean; reason?: string; sha?: string }> {
  const commitRes = await commitPendingChanges(workdir, message);
  if (!commitRes.ok) return { ok: false, reason: commitRes.reason };
  let sha = await headSha(workdir);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await git(workdir, ['push', 'origin', 'HEAD']);
      return { ok: true, sha };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isNonFastForwardRejection(msg)) {
        try {
          await git(workdir, ['pull', '--rebase', 'origin', 'HEAD']);
          sha = await headSha(workdir); // 变基重写了本地提交，刷新为最终真实 sha
          continue;
        } catch {
          return { ok: false, reason: 'merge_conflict' };
        }
      }
      if (attempt === 2) return { ok: false, reason: msg };
    }
  }
  return { ok: false, reason: 'push_failed' };
}