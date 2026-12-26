import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/api/client';
import {
  fetchUploadCached,
  getCachedUploadUrl,
  rememberUploadUrl,
  resetUploadCacheForTest,
} from '../../src/api/uploadCache';

/**
 * 聊天附件拉取缓存测试（T-128）：负缓存 404 一次、blob 缓存复用、in-flight 去重、
 * 非 404 错误可重试、种子 URL 移交。模块级状态跨用例存活 → beforeEach 复位。
 */

const okBlob = () => Promise.resolve(new Blob([new Uint8Array([1])], { type: 'image/png' }));
const notFound = () => Promise.reject(new ApiError('not_found', 404, 'not_found'));

describe('uploadCache', () => {
  beforeEach(() => resetUploadCacheForTest());

  it('404 → 返回 null 入负缓存；同 id 再次拉取不再发请求（负缓存命中）', async () => {
    // Arrange
    const fetcher = vi.fn(notFound);
    // Act
    const first = await fetchUploadCached(7, fetcher);
    const second = await fetchUploadCached(7, fetcher);
    // Assert
    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getCachedUploadUrl(7)).toBeNull(); // 负缓存命中
    expect(getCachedUploadUrl(8)).toBeUndefined(); // 未记录 id = 无缓存
  });

  it('成功 → objectURL 入 blob 缓存；同 id 再次拉取直接复用不重复下载', async () => {
    // Arrange
    const fetcher = vi.fn(okBlob);
    // Act
    const first = await fetchUploadCached(11, fetcher);
    const second = await fetchUploadCached(11, fetcher);
    // Assert
    expect(first).toBe('blob:mock-object-url'); // setup.ts stub
    expect(second).toBe(first); // 同一 objectURL 复用
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getCachedUploadUrl(11)).toBe(first);
  });

  it('并发同 id 拉取 → in-flight 去重只请求一次，共享同一结果', async () => {
    // Arrange：慢 resolve 的 fetcher（返回 Blob，objectURL 由模块内部生成）
    let release: (v: Blob) => void = () => undefined;
    const blob = new Blob([new Uint8Array([1])], { type: 'image/png' });
    const gate = new Promise<Blob>((r) => (release = r));
    const fetcher = vi.fn(() => gate);
    // Act：并发发起，稍后放行
    const p1 = fetchUploadCached(12, fetcher);
    const p2 = fetchUploadCached(12, fetcher);
    release(blob);
    const [r1, r2] = await Promise.all([p1, p2]);
    // Assert
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r1).toBe('blob:mock-object-url'); // setup.ts stub
    expect(r2).toBe(r1); // 两个等待者共享同一 objectURL
    expect(getCachedUploadUrl(12)).toBe(r1);
  });

  it('非 404 错误（500/网络）→ 返回 null 占位但不入负缓存，下次可重试', async () => {
    // Arrange
    const fetcher = vi.fn<(id: number) => Promise<Blob>>().mockRejectedValueOnce(new ApiError('internal', 500, 'internal'));
    // Act
    const first = await fetchUploadCached(13, fetcher);
    const afterFail = getCachedUploadUrl(13);
    const second = await fetchUploadCached(13, fetcher.mockResolvedValueOnce(okBlob() as never));
    // Assert
    expect(first).toBeNull();
    expect(afterFail).toBeUndefined(); // 未记负缓存
    expect(second).toBe('blob:mock-object-url'); // 重试成功
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('rememberUploadUrl → 种子 URL 入缓存；可覆盖已有负缓存记录', async () => {
    // Arrange：先让 id 15 走一次 404
    await fetchUploadCached(15, vi.fn(notFound));
    expect(getCachedUploadUrl(15)).toBeNull();
    // Act
    rememberUploadUrl(15, 'blob:seed-url');
    // Assert：种子接管说明 id 实际有效，负缓存被纠正
    expect(getCachedUploadUrl(15)).toBe('blob:seed-url');
    await expect(fetchUploadCached(15, vi.fn(notFound))).resolves.toBe('blob:seed-url');
  });

  it('环境不支持 createObjectURL → 返回 null 占位，不记 blob 缓存也不误记负缓存', async () => {
    // Arrange：临时摘掉 createObjectURL（setup.ts stub 为 configurable）
    const original = URL.createObjectURL;
    Object.defineProperty(URL, 'createObjectURL', { value: undefined, configurable: true, writable: true });
    try {
      // Act
      const url = await fetchUploadCached(16, vi.fn(okBlob));
      // Assert：无 URL 可用 → 占位；但不入负缓存（id 本身有效）
      expect(url).toBeNull();
      expect(getCachedUploadUrl(16)).toBeUndefined();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { value: original, configurable: true, writable: true });
    }
  });
});
