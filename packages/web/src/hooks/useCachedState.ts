import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { queryCacheGet, queryCacheSet } from '../cache/queryCache';

/**
 * 查询缓存支撑的状态（T-117 stale-while-revalidate 配套 hook）：
 * - 初始值读查询缓存：命中 → 二次进入立即渲染旧数据（无空白），后台 load()/WS 重取后就地更新；
 *   未命中 → initial（调用方传 null，渲染骨架屏）；
 * - 每次写入（含 WS 增量/本地变更的函数式更新）经 effect 同步落缓存，下次挂载直接生效；
 *   null/undefined 不落缓存（null = 尚无数据，缓存命中语义留给骨架屏判定）；
 * - key 变化（任务详情 publicId 切换等）渲染期同步重置为新键缓存值——避免旧键数据
 *   闪现一帧（React 官方「props 变化时调整状态」模式，渲染期 setState 同组件重渲染）。
 *
 * setter 签名与 useState 兼容（直接值/函数式更新均可），调用方既有 set 路径零改动。
 */
export function useCachedState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [box, setBox] = useState<{ key: string; value: T }>(() => ({ key, value: queryCacheGet<T>(key) ?? initial }));

  // 渲染期键变化重置：新键缓存命中取缓存、未命中回落 initial（骨架屏），不等 effect
  if (box.key !== key) {
    setBox({ key, value: queryCacheGet<T>(key) ?? initial });
  }
  const value = box.key === key ? box.value : (queryCacheGet<T>(key) ?? initial);

  const setValue = useCallback<Dispatch<SetStateAction<T>>>(
    (update) => {
      setBox((prev) => {
        const base = prev.key === key ? prev.value : (queryCacheGet<T>(key) ?? initial);
        return { key, value: typeof update === 'function' ? (update as (p: T) => T)(base) : update };
      });
    },
    [key, initial],
  );

  // 写回缓存（提交后 effect；null/undefined 跳过——「尚无数据」不是可缓存状态）
  useEffect(() => {
    if (value !== null && value !== undefined) queryCacheSet(key, value);
  }, [key, value]);

  return [value, setValue];
}