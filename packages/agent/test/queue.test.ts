import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkdirLock, workdirLockPath } from '../src/queue.js';

let dir: string;
let locksRoot: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tr-lock-'));
  locksRoot = mkdtempSync(join(tmpdir(), 'tr-locks-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(locksRoot, { recursive: true, force: true });
});

describe('WorkdirLock（per-workdir 串行，跨进程文件锁，锁文件集中自管根）', () => {
  it('首次获取成功；二次获取（同实例幂等/异实例互斥）', () => {
    const a = new WorkdirLock(dir, locksRoot);
    expect(a.tryAcquire()).toBe(true);
    expect(a.tryAcquire()).toBe(true); // 同实例重入
    const b = new WorkdirLock(dir, locksRoot);
    expect(b.tryAcquire()).toBe(false); // 异实例互斥
    a.release();
    expect(b.tryAcquire()).toBe(true);
    b.release();
    expect(new WorkdirLock(dir, locksRoot).tryAcquire()).toBe(true);
  });

  it('锁文件落在集中 locks 目录且 release 后删除；workdir 零污染（回归：不再出现 .taskrelay/）', () => {
    const a = new WorkdirLock(dir, locksRoot);
    expect(a.tryAcquire()).toBe(true);
    expect(existsSync(workdirLockPath(dir, locksRoot))).toBe(true);
    expect(existsSync(join(dir, '.taskrelay'))).toBe(false); // 项目 workdir 保持洁净
    a.release();
    expect(existsSync(workdirLockPath(dir, locksRoot))).toBe(false);
  });

  it('不同 workdir 锁相互独立（不误互斥）', () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'tr-lock2-'));
    try {
      const a = new WorkdirLock(dir, locksRoot);
      const b = new WorkdirLock(dir2, locksRoot);
      expect(a.tryAcquire()).toBe(true);
      expect(b.tryAcquire()).toBe(true); // 异 workdir 不互阻
      a.release();
      b.release();
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('stale lock（持锁进程已死）自动回收', () => {
    mkdirSync(locksRoot, { recursive: true });
    writeFileSync(workdirLockPath(dir, locksRoot), '999999999'); // 不存在进程
    const a = new WorkdirLock(dir, locksRoot);
    expect(a.tryAcquire()).toBe(true);
    a.release();
  });

  it('release 未持有时 noop', () => {
    const a = new WorkdirLock(dir, locksRoot);
    expect(() => a.release()).not.toThrow();
    expect(a.isHeld()).toBe(false);
  });
});