import { openSync, closeSync, unlinkSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * per-workdir 文件锁（跨进程可见，architecture §5 / consistency M4）：
 * 同 workdir 串行执行，防互踩；O_EXCL 原子创建。
 *
 * 锁文件落自管根 `~/.taskrelay/locks/`（按 workdir 绝对路径 sha256 取 16 hex 命名），
 * **不写入项目 workdir**——避免污染用户 git status 与任务快照裁定
 * （与任务图片落 task-inputs 自管根同一原则，cli.ts attachments 注释）。
 */

/** 集中锁目录缺省值（测试可经构造函数第二参注入临时目录） */
export function defaultLocksRoot(): string {
  return join(homedir(), '.taskrelay', 'locks');
}

/** workdir → 锁文件路径（resolve 归一化后哈希；跨平台安全文件名） */
export function workdirLockPath(dir: string, locksRoot: string = defaultLocksRoot()): string {
  const key = createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 16);
  return join(locksRoot, `${key}.lock`);
}

export class WorkdirLock {
  private held = false;

  constructor(
    private dir: string,
    private readonly locksRoot: string = defaultLocksRoot(),
  ) {}

  private lockPath(): string {
    return workdirLockPath(this.dir, this.locksRoot);
  }

  tryAcquire(): boolean {
    if (this.held) return true;
    const path = this.lockPath();
    mkdirSync(this.locksRoot, { recursive: true }); // 真实错误（权限等）fail loud，不进回收分支
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      this.held = true;
      return true;
    } catch (err) {
      // 仅 EEXIST（锁已被持）进 stale 回收；其他错误（ENOENT/EACCES…）直接抛出，防无限递归
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        const pid = Number(readFileSync(path, 'utf8'));
        if (Number.isInteger(pid) && pid > 0) {
          process.kill(pid, 0);
          return false; // 持锁进程存活
        }
      } catch {
        // 进程不存在或不可读 → stale
      }
      try {
        unlinkSync(path);
        return this.tryAcquire(); // stale 已回收，重试一次即成功（不会成环）
      } catch {
        return false; // 回收失败（权限等）→ 保守视为占用，不递归
      }
    }
  }

  release(): void {
    if (!this.held) return;
    try {
      unlinkSync(this.lockPath());
    } catch {
      /* ignore */
    }
    this.held = false;
  }

  isHeld(): boolean {
    return this.held;
  }
}