import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { CHAT_DRAFT_SAVE_DEBOUNCE_MS, useChatDraftPersistence } from '../../src/hooks/useChatDraft';
import { loadChatDraft, saveChatDraft } from '../../src/chat-draft';
import type { UseChatDraftOptions } from '../../src/hooks/useChatDraft';

const baseOpts = (over: Partial<UseChatDraftOptions> = {}): UseChatDraftOptions => ({
  sessionId: 1,
  enabled: true,
  text: '',
  images: [],
  onRestoreImages: vi.fn(),
  ...over,
});

describe('useChatDraftPersistence（T-124 草稿编排）', () => {
  it('节流保存：文本变化停顿 300ms 才落盘', () => {
    vi.useFakeTimers();
    const { rerender } = renderHook((props: UseChatDraftOptions) => useChatDraftPersistence(props), { initialProps: baseOpts() });
    rerender(baseOpts({ text: '半写' }));
    expect(loadChatDraft(1)).toBeNull(); //  debounce 未到期不写
    act(() => {
      vi.advanceTimersByTime(CHAT_DRAFT_SAVE_DEBOUNCE_MS);
    });
    expect(loadChatDraft(1)?.text).toBe('半写');
  });

  it('卸载 flush：未落盘的末次输入在卸载（切页）时同步写', () => {
    vi.useFakeTimers();
    const { rerender, unmount } = renderHook((props: UseChatDraftOptions) => useChatDraftPersistence(props), { initialProps: baseOpts() });
    rerender(baseOpts({ text: '末次输入' }));
    act(() => {
      vi.advanceTimersByTime(100); // debounce 未到期
    });
    expect(loadChatDraft(1)).toBeNull();
    unmount();
    expect(loadChatDraft(1)?.text).toBe('末次输入');
  });

  it('enabled=false 或 sessionId=null：不存不恢复（已结束/草稿态限定）', () => {
    vi.useFakeTimers();
    saveChatDraft(1, { text: '旧草稿', images: [] });
    const onRestoreImages = vi.fn();
    const { rerender } = renderHook((props: UseChatDraftOptions) => useChatDraftPersistence(props), {
      initialProps: baseOpts({ enabled: false, onRestoreImages }),
    });
    expect(onRestoreImages).not.toHaveBeenCalled();
    rerender(baseOpts({ sessionId: null, onRestoreImages }));
    rerender(baseOpts({ sessionId: null, enabled: false, text: '新输入', onRestoreImages }));
    act(() => {
      vi.advanceTimersByTime(CHAT_DRAFT_SAVE_DEBOUNCE_MS);
    });
    expect(loadChatDraft(1)?.text).toBe('旧草稿'); // 不可存态不以空值覆盖旧草稿
  });

  it('挂载恢复：草稿含图片经 onRestoreImages 种子；无图片不回调', () => {
    saveChatDraft(1, { text: 't', images: [{ id: 5, filename: 'f.png' }] });
    const onRestoreImages = vi.fn();
    renderHook((props: UseChatDraftOptions) => useChatDraftPersistence(props), { initialProps: baseOpts({ onRestoreImages }) });
    expect(onRestoreImages).toHaveBeenCalledWith([{ id: 5, filename: 'f.png' }]);

    saveChatDraft(2, { text: 't2', images: [] });
    const cb2 = vi.fn();
    renderHook((props: UseChatDraftOptions) => useChatDraftPersistence(props), { initialProps: baseOpts({ sessionId: 2, onRestoreImages: cb2 }) });
    expect(cb2).not.toHaveBeenCalled();
  });

  it('图片队列投影变化触发保存（待发送图入草稿）', () => {
    vi.useFakeTimers();
    const { rerender } = renderHook((props: UseChatDraftOptions) => useChatDraftPersistence(props), { initialProps: baseOpts() });
    rerender(baseOpts({ images: [{ id: 9, filename: 'i.png' }] }));
    act(() => {
      vi.advanceTimersByTime(CHAT_DRAFT_SAVE_DEBOUNCE_MS);
    });
    expect(loadChatDraft(1)?.images).toEqual([{ id: 9, filename: 'i.png' }]);
  });

  it('不可存态不留快照：卸载 flush 不写回（active→只读后切页不复活旧值）', () => {
    vi.useFakeTimers();
    const { rerender, unmount } = renderHook((props: UseChatDraftOptions) => useChatDraftPersistence(props), { initialProps: baseOpts() });
    rerender(baseOpts({ text: '可存值' }));
    rerender(baseOpts({ enabled: false })); // 会话转只读：快照清空
    unmount();
    expect(loadChatDraft(1)).toBeNull();
  });
});