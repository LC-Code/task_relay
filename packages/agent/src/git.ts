import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * 变更捕获与自动提交推送（PRD F6）：
 * 执行前快照裁定由 Hub/runner 约定——captureChanges 返回含 untracked 的 diff；
 * commitAndPush 提交并推送（3 次重试，非快进安全快进）。
 */

export interface ChangeSnapshot {
  diff: string;
  commits: Array<{ sha: string; message: string }>;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 });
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

/** 含 untracked 新文件的变更 diff（git diff HEAD + untracked 内容以 /dev/null 对比） */
export async function captureChanges(workdir: string): Promise<ChangeSnapshot | null> {
  try {
    await git(workdir, ['rev-parse', '--git-dir']);
  } catch {
    return null; // 非 git 目录
  }
  const tracked = await git(workdir, ['diff', 'HEAD']);
  const untrackedList = await git(workdir, ['ls-files', '--others', '--exclude-standard']);
  let untrackedDiff = '';
  for (const file of untrackedList.split('\n').filter((f) => f.length > 0)) {
    untrackedDiff += await gitSafe(workdir, ['diff', '--no-index', '--', '/dev/null', file]);
  }
  const diff = `${tracked}${untrackedDiff}`;
  const status = await git(workdir, ['status', '--porcelain']);
  const commits = status.length > 0 ? [] : [];
  return { diff, commits };
}

/** 执行后提交并推送（best-effort；冲突/权限拒绝停止并留痕由调用方记录线程） */
export async function commitAndPush(workdir: string, message: string): Promise<{ ok: boolean; reason?: string; sha?: string }> {
  try {
    await git(workdir, ['add', '-A']);
    await git(workdir, ['commit', '-m', message]);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  let sha: string | undefined;
  try {
    sha = (await git(workdir, ['rev-parse', 'HEAD'])).trim();
  } catch {
    sha = undefined;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await git(workdir, ['push', 'origin', 'HEAD']);
      return { ok: true, sha };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('non-fast-forward')) {
        try {
          await git(workdir, ['pull', '--rebase', 'origin', 'HEAD']);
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