import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * T-131 本地仓库校验与自动 clone（机器本地事实层）。
 *
 * 弱校验语义（验收钉死）：目录存在 + 是 git 仓库 + git remote 与项目远程清单匹配；
 * 不匹配仅警告不阻断（避免历史目录被卡死）；不做盘符/平台格式假设，字符串级校验。
 * clone 回退序：主地址优先，失败按序试镜像（Gitee 镜像解国内网络问题）；
 * 凭据完全靠机器本地 git 环境（SSH key / credential helper），平台只存 URL 不存凭据。
 */

export type SpawnLike = (cmd: string, args: readonly string[], opts: { cwd?: string }) => { status: number; stdout: string; stderr: string };

const defaultSpawn: SpawnLike = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: 'utf8', timeout: 30 * 60 * 1000 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/** 远程地址归一化为比较键：剥 scheme/userinfo/host 差异与 .git 后缀，只留「host/path」或 scp path
 *  （同仓库 SSH/HTTPS/镜像多协议写法归一到同一键；大小写不敏感） */
export function remoteRepoKey(url: string): string {
  let s = url.trim().replace(/\.git$/i, '');
  // scp 形态 git@host:path
  const scp = /^([^/@\s]+)@([^:\s]+):(.+)$/.exec(s);
  if (scp) return `${scp[2]}/${scp[3]}`.toLowerCase();
  // scheme://[userinfo@]host/path
  const u = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/@\s]*@)?([^/\s]+)(\/.*)?$/i.exec(s);
  if (u) return `${u[2]}${u[3] ?? ''}`.toLowerCase();
  return s.toLowerCase();
}

export interface RepoCheck {
  exists: boolean;
  is_git: boolean;
  /** 本地 git remote 与项目远程清单有归一交集（remotes 空 = 无从匹配，恒 false 不报警告） */
  remote_match: boolean;
  warnings: string[];
}

/** 弱校验三连：目录存在 / 是 git 仓库 / remote 与清单匹配；警告收集不阻断 */
export function validateLocalRepo(workdir: string, remotes: readonly string[], run: SpawnLike = defaultSpawn): RepoCheck {
  const warnings: string[] = [];
  const exists = existsSync(workdir);
  if (!exists) {
    warnings.push(`目录不存在：${workdir}（派发时将按远程清单自动 clone）`);
    return { exists: false, is_git: false, remote_match: false, warnings };
  }
  const isGit = run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: workdir }).status === 0;
  if (!isGit) warnings.push(`目录不是 git 仓库：${workdir}（可经 Web「重新 clone」兜底重建）`);
  let remoteMatch = false;
  if (isGit && remotes.length > 0) {
    const out = run('git', ['remote', '-v'], { cwd: workdir });
    const localKeys = new Set(
      out.stdout
        .split('\n')
        .map((line) => line.split('\t')[1]?.split(' ')[0])
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .map(remoteRepoKey),
    );
    remoteMatch = remotes.some((r) => localKeys.has(remoteRepoKey(r)));
    if (!remoteMatch) warnings.push(`git remote 与项目远程清单不匹配：${workdir}（仅警告不阻断；请核对远程地址清单或本地目录归属）`);
  }
  return { exists: true, is_git: isGit, remote_match: remoteMatch, warnings };
}

export interface EnsureRepoResult {
  ok: boolean;
  error?: string;
  /** 实际 clone 来源（已是 git 仓库跳过时为 undefined） */
  cloned_from?: string;
}

/** 确保 workdir 为可用 git 仓库：已是 → 幂等跳过（不碰本地更改）；存在非 git → 报错不破坏现场；
 *  缺失 → 按 remotes 序 clone（主优先、镜像回退；父目录递归创建） */
export function ensureRepoCloned(workdir: string, remotes: readonly string[], run: SpawnLike = defaultSpawn): EnsureRepoResult {
  if (workdir.trim() === '') return { ok: false, error: 'workdir 为空' };
  if (existsSync(workdir)) {
    const isGit = run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: workdir }).status === 0;
    if (isGit) return { ok: true };
    return { ok: false, error: `workdir 存在但不是 git 仓库：${workdir}（请人工处置后重试，平台不自动破坏现场）` };
  }
  if (remotes.length === 0) return { ok: false, error: `项目未登记远程地址清单，无法 clone 到：${workdir}` };
  mkdirSync(dirname(workdir), { recursive: true });
  const failures: string[] = [];
  for (const url of remotes) {
    const r = run('git', ['clone', '--', url, workdir], {});
    if (r.status === 0) return { ok: true, cloned_from: url };
    failures.push(`${url} → ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.status}`}`);
  }
  return { ok: false, error: `clone 失败（主+镜像序全试）：${failures.join('；')}` };
}