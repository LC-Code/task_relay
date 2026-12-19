import { openSync, closeSync, unlinkSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * per-workdir 文件锁（跨进程可见，architecture §5 / consistency M4）：
 * 同 workdir 串行执行，防互踩；O_EXCL 原子创建。
 */
export class WorkdirLock {
  private held = false;

  constructor(private dir: string) {}

  private lockPath(): string {
    return join(this.dir, '.taskrelay', 'workdir.lock');
  }

  tryAcquire(): boolean {
    if (this.held) return true;
    const path = this.lockPath();
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      this.held = true;
      return true;
    } catch {
      // 锁存在：检查持锁进程是否已死（stale lock 回收）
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
      } catch {
        /* ignore */
      }
      return this.tryAcquire();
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

export function ensureLockDir(workdir: string): void {
  mkdirSync(join(workdir, '.taskrelay'), { recursive: true });
}