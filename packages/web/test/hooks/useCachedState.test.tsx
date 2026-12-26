import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { queryCacheClear, queryCacheGet, queryCacheSet } from '../../src/cache/queryCache';
import { useCachedState } from '../../src/hooks/useCachedState';

/**
 * T-117 useCachedState：缓存种子化初值（二次进入旧数据直出）/ 写回缓存（含函数式更新）/
 * null 不落缓存 / key 变化渲染期同步重置（旧键数据不闪现）。
 */
describe('useCachedState 查询缓存支撑状态', () => {
  beforeEach(() => {
    queryCacheClear();
  });

  it('首访无缓存 → initial；写入后同步落缓存', () => {
    const { result } = renderHook(() => useCachedState<string[] | null>('list', null));
    expect(result.current[0]).toBeNull();
    act(() => {
      result.current[1](['a', 'b']);
    });
    expect(result.current[0]).toEqual(['a', 'b']);
    expect(queryCacheGet('list')).toEqual(['a', 'b']);
  });

  it('重挂载命中缓存 → 初值即缓存数据（不等任何请求）', () => {
    queryCacheSet('list', ['cached']);
    const { result } = renderHook(() => useCachedState<string[] | null>('list', null));
    expect(result.current[0]).toEqual(['cached']);
  });

  it('函数式更新与 useState 签名兼容，逐步写回缓存', () => {
    const { result } = renderHook(() => useCachedState<number | null>('counter', null));
    act(() => {
      result.current[1]((prev) => (prev ?? 0) + 1);
    });
    act(() => {
      result.current[1]((prev) => (prev ?? 0) + 1);
    });
    expect(result.current[0]).toBe(2);
    expect(queryCacheGet('counter')).toBe(2);
  });

  it('null 不落缓存（「尚无数据」不是可缓存状态）', () => {
    queryCacheSet('k', ['data']);
    const { result } = renderHook(() => useCachedState<string[] | null>('k', null));
    act(() => {
      result.current[1](null);
    });
    expect(result.current[0]).toBeNull();
    // 缓存保留旧值（null 写入被跳过），重进仍命中
    expect(queryCacheGet('k')).toEqual(['data']);
  });

  it('key 变化渲染期同步重置为新键缓存值（旧键数据不闪现一帧）', () => {
    queryCacheSet('a', 'value-a');
    queryCacheSet('b', 'value-b');
    const { result, rerender } = renderHook(({ key }: { key: string }) => useCachedState<string | null>(key, null), {
      initialProps: { key: 'a' },
    });
    expect(result.current[0]).toBe('value-a');
    rerender({ key: 'b' });
    expect(result.current[0]).toBe('value-b');
  });

  it('key 变化且新键无缓存 → 回落 initial（骨架屏语义）', () => {
    queryCacheSet('a', 'value-a');
    const { result, rerender } = renderHook(({ key }: { key: string }) => useCachedState<string | null>(key, null), {
      initialProps: { key: 'a' },
    });
    rerender({ key: 'fresh' });
    expect(result.current[0]).toBeNull();
  });

  it('key 变化后写入落到新键（旧键缓存不被污染）', () => {
    queryCacheSet('a', 'value-a');
    const { result, rerender } = renderHook(({ key }: { key: string }) => useCachedState<string | null>(key, null), {
      initialProps: { key: 'a' },
    });
    rerender({ key: 'b' });
    act(() => {
      result.current[1]('value-b');
    });
    expect(queryCacheGet('b')).toBe('value-b');
    expect(queryCacheGet('a')).toBe('value-a');
  });
});