import { beforeEach, describe, expect, it } from 'vitest';
import { cacheKeys } from '../../src/cache/keys';
import { queryCacheClear, queryCacheGet, queryCacheSet, queryCacheSize } from '../../src/cache/queryCache';

/**
 * T-117 内存查询缓存层：键值隔离 / 覆盖语义 / 全量清空（登出切号防残留）。
 * 用例间清理由 test/setup.ts afterEach 统一执行，此处 beforeEach 双保险。
 */
describe('queryCache 内存查询缓存', () => {
  beforeEach(() => {
    queryCacheClear();
  });

  it('未命中返回 undefined；写入后命中返回原值', () => {
    expect(queryCacheGet('missing')).toBeUndefined();
    queryCacheSet('k', { a: 1 });
    expect(queryCacheGet('k')).toEqual({ a: 1 });
  });

  it('键相互隔离：同接口不同参数（taskDetail T-1/T-2）互不覆盖', () => {
    queryCacheSet(cacheKeys.taskDetail('T-1'), { id: 'T-1' });
    queryCacheSet(cacheKeys.taskDetail('T-2'), { id: 'T-2' });
    expect(queryCacheGet(cacheKeys.taskDetail('T-1'))).toEqual({ id: 'T-1' });
    expect(queryCacheGet(cacheKeys.taskDetail('T-2'))).toEqual({ id: 'T-2' });
    expect(queryCacheSize()).toBe(2);
  });

  it('同键后写覆盖先写（最近一次成功响应为准）', () => {
    queryCacheSet(cacheKeys.boardTasks, [1]);
    queryCacheSet(cacheKeys.boardTasks, [1, 2]);
    expect(queryCacheGet(cacheKeys.boardTasks)).toEqual([1, 2]);
    expect(queryCacheSize()).toBe(1);
  });

  it('stats 组合键按 范围+口径+项目 区分', () => {
    queryCacheSet(cacheKeys.stats('30d', 'mine', null), { tag: 'a' });
    queryCacheSet(cacheKeys.stats('7d', 'mine', null), { tag: 'b' });
    queryCacheSet(cacheKeys.stats('30d', 'mine', 2), { tag: 'c' });
    expect(queryCacheGet(cacheKeys.stats('30d', 'mine', null))).toEqual({ tag: 'a' });
    expect(queryCacheGet(cacheKeys.stats('7d', 'mine', null))).toEqual({ tag: 'b' });
    expect(queryCacheGet(cacheKeys.stats('30d', 'mine', 2))).toEqual({ tag: 'c' });
  });

  it('clear 全量清空（登出/切换账号语义）', () => {
    queryCacheSet('a', 1);
    queryCacheSet('b', 2);
    queryCacheClear();
    expect(queryCacheSize()).toBe(0);
    expect(queryCacheGet('a')).toBeUndefined();
    expect(queryCacheGet('b')).toBeUndefined();
  });
});