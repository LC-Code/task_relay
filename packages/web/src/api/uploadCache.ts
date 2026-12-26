import { ApiError } from './client';

/**
 * 聊天附件拉取缓存（T-128，模块级 = 页面生命周期，跨组件挂载/会话切换存活）：
 * - 负缓存：404 失效 id（建任务/SVG 定稿转存后 uploads 行已删除，属既定语义）只请求一次，
 *   杜绝重挂载反复 404 的请求风暴（页面刷新重置可接受）；
 * - blob 缓存：成功拉取的 objectURL 按 id 复用，重挂载不再重复下载；页面级持有不主动
 *   revoke（聊天图片量可控，避免过早回收导致图裂）；
 * - in-flight 去重：同 id 并发请求合并为一次。
 */

/** 缓存值：string = objectURL（可显示）；null = 失效占位（404）；undefined = 无记录（需请求） */
export type CachedUploadUrl = string | null | undefined;

const negCache = new Set<number>();
const blobCache = new Map<number, string>();
const inflight = new Map<number, Promise<string | null>>();

/** 同步查缓存：命中（objectURL / 负缓存占位）直接可用，不发请求 */
export function getCachedUploadUrl(id: number): CachedUploadUrl {
  const url = blobCache.get(id);
  if (url !== undefined) return url;
  if (negCache.has(id)) return null;
  return undefined;
}

/**
 * 拉取附件缩略图 URL（缓存优先）：未命中才经 fetcher 真实请求。成功 → objectURL 入
 * blob 缓存；404 → 入负缓存；两者都只发生一次。其余错误（网络/500 等）返回 null 占位
 * 但不记负缓存——临时性故障值得重试，组件实例内防重由调用方负责。
 * fetcher 由调用方注入（绑定 api.fetchUpload），本模块不感知认证/网络细节。
 */
export function fetchUploadCached(id: number, fetcher: (id: number) => Promise<Blob>): Promise<string | null> {
  const hit = getCachedUploadUrl(id);
  if (hit !== undefined) return Promise.resolve(hit);
  const running = inflight.get(id);
  if (running) return running;
  const p = fetcher(id)
    .then((blob) => {
      let url: string | null = null;
      try {
        if (typeof URL.createObjectURL === 'function') url = URL.createObjectURL(blob);
      } catch {
        /* jsdom 等环境不支持 object URL → 无 URL 可缓存，回落占位 */
      }
      if (url !== null) blobCache.set(id, url);
      return url;
    })
    .catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 404) negCache.add(id);
      return null;
    })
    .finally(() => {
      inflight.delete(id);
    });
  inflight.set(id, p);
  return p;
}

/** 种子 URL 移交（发送成功后本地预览 objectURL 升级为页面级缓存持有，重挂载免再 fetch） */
export function rememberUploadUrl(id: number, url: string): void {
  negCache.delete(id); // 防御：种子接管说明该 id 实际有效
  blobCache.set(id, url);
}

/** 测试隔离：清空全部缓存状态（模块级状态跨用例存活，测试需逐用例复位） */
export function resetUploadCacheForTest(): void {
  negCache.clear();
  blobCache.clear();
  inflight.clear();
}
