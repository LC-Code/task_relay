import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkdirLock, ensureLockDir } from '../src/queue.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tr-lock-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('WorkdirLock（per-workdir 串行，跨进程文件锁）', () => {
  it('首次获取成功；二次获取（同实例幂等/异实例互斥）', () => {
    ensureLockDir(dir);
    const a = new WorkdirLock(dir);
    expect(a.tryAcquire()).toBe(true);
    expect(a.tryAcquire()).toBe(true); // 同实例重入
    const b = new WorkdirLock(dir);
    expect(b.tryAcquire()).toBe(false); // 异实例互斥
    a.release();
    expect(b.tryAcquire()).toBe(true);
    b.release();
    expect(new WorkdirLock(dir).tryAcquire()).toBe(true);
  });

  it('stale lock（持锁进程已死）自动回收', () => {
    ensureLockDir(dir);
    writeFileSync(join(dir, '.taskrelay', 'workdir.lock'), '999999999'); // 不存在进程
    const a = new WorkdirLock(dir);
    expect(a.tryAcquire()).toBe(true);
    a.release();
  });

  it('release 未持有时 noop', () => {
    const a = new WorkdirLock(dir);
    expect(() => a.release()).not.toThrow();
    expect(a.isHeld()).toBe(false);
  });
});