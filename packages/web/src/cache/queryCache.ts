/**
 * 内存查询缓存（T-117 stale-while-revalidate）：键 = 接口 + 参数（cacheKeys 单点定义），
 * 值 = 最近一次成功响应。页面重挂载命中缓存 → 立即渲染旧数据（消除整页「加载中…」空白），
 * 同时 load()/轮询后台静默重取、到达后就地更新；未命中 → 骨架屏（首次进入）。
 *
 * 生命周期：模块级 Map——刷新浏览器即归零（回到骨架屏，可接受）；登出/切换账号/401 会话
 * 失效时 auth 层调 queryCacheClear() 全量清空，防跨账号数据残留。无 TTL/逐出：页面级
 * 查询键数量有限（列表 + 按 id 详情），单会话内存占用可忽略。
 *
 * 写缓存的时机沿用既有数据路径：load()/轮询成功响应、WS 帧驱动的本地状态变更
 * （useCachedState 写回 effect）——缓存只是「上一次的样子」，正确性仍以服务端重取为准。
 */

interface CacheEntry {
  data: unknown;
  updatedAt: number;
}

const store = new Map<string, CacheEntry>();

/** 读缓存；未命中返回 undefined（调用方以 `?? initial` 回落） */
export function queryCacheGet<T>(key: string): T | undefined {
  return store.get(key)?.data as T | undefined;
}

/** 写缓存（仅成功响应/有效状态值；null/undefined 不落缓存由调用方守卫） */
export function queryCacheSet<T>(key: string, data: T): void {
  store.set(key, { data, updatedAt: Date.now() });
}

/** 全量清空（登出/切换账号/401 会话失效）：防跨账号数据残留 */
export function queryCacheClear(): void {
  store.clear();
}

/** 当前缓存条目数（测试/诊断用） */
export function queryCacheSize(): number {
  return store.size;
}