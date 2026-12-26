import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useChatImages } from '../../src/hooks/useChatImages';
import type { ApiClient } from '../../src/api/client';

/**
 * useChatImages.restore 草稿恢复种子入口（T-124）：入队去重 + 附件通道重拉缩略图
 * （成功回填 previewUrl / 失败回落文件名 / 队列已无该条目回收 URL 防泄漏）。
 */

const stubClient = (over: Partial<ApiClient> = {}): ApiClient =>
  ({
    uploadImage: vi.fn(async () => ({ id: 0, filename: 'x' })),
    fetchUpload: vi.fn(async () => new Blob(['x'])),
    ...over,
  }) as unknown as ApiClient;

/** 冲刷微任务队列（restore 内异步 fetch 的 .then 链） */
const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('useChatImages.restore（T-124 草稿图片恢复）', () => {
  it('入队去重 + 非法种子剔除；fetch 成功回填缩略图 URL', async () => {
    const fetchUpload = vi.fn(async () => new Blob(['x']));
    const { result } = renderHook(() => useChatImages({ client: stubClient({ fetchUpload }) }));
    act(() => {
      result.current.restore([
        { id: 1, filename: 'a.png' },
        { id: 1, filename: 'a.png' },
        { id: -2, filename: 'bad' },
        { id: 3, filename: '' },
      ]);
    });
    expect(result.current.pendingImages).toEqual([{ id: 1, filename: 'a.png', previewUrl: '' }]);
    expect(fetchUpload).toHaveBeenCalledTimes(1);
    await flush();
    // setup.ts 统一 stub createObjectURL → 固定 mock URL
    expect(result.current.pendingImages[0].previewUrl).toBe('blob:mock-object-url');
  });

  it('fetch 失败（如建任务转存后 404）→ 保持文件名占位', async () => {
    const fetchUpload = vi.fn(async () => {
      throw new Error('not_found');
    });
    const { result } = renderHook(() => useChatImages({ client: stubClient({ fetchUpload }) }));
    act(() => {
      result.current.restore([{ id: 1, filename: 'a.png' }]);
    });
    await flush();
    expect(result.current.pendingImages[0].previewUrl).toBe('');
  });

  it('fetch 返回前条目已移出队列 → 回收 URL 防泄漏', async () => {
    let resolveFetch: (blob: Blob) => void = () => undefined;
    const fetchUpload = vi.fn(() => new Promise<Blob>((resolve) => {
      resolveFetch = resolve;
    }));
    const { result } = renderHook(() => useChatImages({ client: stubClient({ fetchUpload }) }));
    act(() => {
      result.current.restore([{ id: 1, filename: 'a.png' }]);
    });
    act(() => {
      result.current.removePendingImage(0);
    });
    vi.mocked(URL.revokeObjectURL).mockClear();
    await act(async () => {
      resolveFetch(new Blob(['x']));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-object-url');
    expect(result.current.pendingImages).toEqual([]);
  });

  it('空数组 / 全非法种子 → no-op（不 fetch 不入队）', () => {
    const fetchUpload = vi.fn();
    const { result } = renderHook(() => useChatImages({ client: stubClient({ fetchUpload }) }));
    act(() => {
      result.current.restore([]);
      result.current.restore([{ id: 0, filename: '' }]);
    });
    expect(fetchUpload).not.toHaveBeenCalled();
    expect(result.current.pendingImages).toEqual([]);
  });
});