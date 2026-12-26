import { describe, expect, it, vi } from 'vitest';
import { CHAT_DRAFT_MAX_SESSIONS, clearChatDraft, loadChatDraft, saveChatDraft, setChatDraftStorage, type ChatDraftStorage } from '../src/chat-draft';

const KEY = 'taskrelay.chat-draft.v1';

/** 注入自有内存存储（覆盖 setup 的每用例替身）：返回可检视 raw 的 map 句柄 */
function useMemStorage(): Map<string, string> {
  const mem = new Map<string, string>();
  const storage: ChatDraftStorage = {
    getItem: (key) => mem.get(key) ?? null,
    setItem: (key, value) => {
      mem.set(key, value);
    },
  };
  setChatDraftStorage(storage);
  return mem;
}

const rawStore = (mem: Map<string, string>): { order: number[]; drafts: Record<string, unknown> } | null => {
  const raw = mem.get(KEY);
  return raw === undefined ? null : (JSON.parse(raw) as { order: number[]; drafts: Record<string, unknown> });
};

describe('chat-draft 草稿持久化（T-124）', () => {
  it('存/取往返：文本 + 图片种子按会话 id 隔离', () => {
    saveChatDraft(1, { text: '半写草稿', images: [{ id: 7, filename: 'a.png' }] });
    expect(loadChatDraft(1)).toEqual({ text: '半写草稿', images: [{ id: 7, filename: 'a.png' }] });
    expect(loadChatDraft(2)).toBeNull();
    // 返回副本：就地修改不污染存储
    const draft = loadChatDraft(1);
    draft?.images.push({ id: 8, filename: 'b.png' });
    expect(loadChatDraft(1)?.images).toEqual([{ id: 7, filename: 'a.png' }]);
  });

  it('空草稿（文本 trim 空且无图）不产生草稿；已有草稿被空值清除', () => {
    const mem = useMemStorage();
    saveChatDraft(1, { text: '', images: [] });
    expect(loadChatDraft(1)).toBeNull();
    saveChatDraft(2, { text: 'x', images: [] });
    saveChatDraft(2, { text: '   ', images: [] });
    expect(loadChatDraft(2)).toBeNull();
    expect(rawStore(mem)?.drafts).toEqual({});
    expect(rawStore(mem)?.order).toEqual([]);
  });

  it('clear 删该会话草稿，其余会话不受影响；键不存在重复 clear 无操作', () => {
    const mem = useMemStorage();
    saveChatDraft(1, { text: 'a', images: [] });
    saveChatDraft(2, { text: 'b', images: [] });
    clearChatDraft(1);
    expect(loadChatDraft(1)).toBeNull();
    expect(loadChatDraft(2)?.text).toBe('b');
    expect(() => clearChatDraft(1)).not.toThrow();
    expect(rawStore(mem)?.order).toEqual([2]);
  });

  it('LRU 上限：超上限写入淘汰最旧会话，最近写入保留', () => {
    const mem = useMemStorage();
    for (let i = 1; i <= CHAT_DRAFT_MAX_SESSIONS + 1; i++) saveChatDraft(i, { text: `t${i}`, images: [] });
    expect(loadChatDraft(1)).toBeNull();
    expect(loadChatDraft(2)?.text).toBe('t2');
    expect(loadChatDraft(CHAT_DRAFT_MAX_SESSIONS + 1)?.text).toBe(`t${CHAT_DRAFT_MAX_SESSIONS + 1}`);
    expect(rawStore(mem)?.order.length).toBe(CHAT_DRAFT_MAX_SESSIONS);
  });

  it('写入即 LRU touch：重写的会话移序尾，淘汰顺延为次旧', () => {
    const mem = useMemStorage();
    for (let i = 1; i <= CHAT_DRAFT_MAX_SESSIONS; i++) saveChatDraft(i, { text: `t${i}`, images: [] });
    saveChatDraft(1, { text: 't1-again', images: [] });
    saveChatDraft(CHAT_DRAFT_MAX_SESSIONS + 1, { text: 'new', images: [] });
    expect(loadChatDraft(2)).toBeNull();
    expect(loadChatDraft(1)?.text).toBe('t1-again');
    expect(rawStore(mem)?.order.at(-1)).toBe(CHAT_DRAFT_MAX_SESSIONS + 1);
  });

  it('损坏 JSON / 形状不符 → 脏数据防御（load null / 非法条目剔除）', () => {
    const mem = useMemStorage();
    mem.set(KEY, '{oops');
    expect(loadChatDraft(1)).toBeNull();
    mem.set(KEY, JSON.stringify({ order: 'x', drafts: {} }));
    expect(loadChatDraft(1)).toBeNull();
    mem.set(KEY, JSON.stringify({ order: [1], drafts: { 1: { text: 42, images: [] } } }));
    expect(loadChatDraft(1)).toBeNull();
    mem.set(
      KEY,
      JSON.stringify({ order: [1], drafts: { 1: { text: 'ok', images: [{ id: -1, filename: 'a' }, { id: 2, filename: 3 }, { id: 3, filename: 'c.png' }] } } }),
    );
    expect(loadChatDraft(1)).toEqual({ text: 'ok', images: [{ id: 3, filename: 'c.png' }] });
  });

  it('存储不可用（隐私模式抛错）→ 静默降级不抛', () => {
    setChatDraftStorage({
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    });
    expect(() => saveChatDraft(1, { text: 'x', images: [] })).not.toThrow();
    expect(loadChatDraft(1)).toBeNull();
    expect(() => clearChatDraft(1)).not.toThrow();
  });

  it('无存储环境（getStorage null）→ 无草稿静默', () => {
    vi.stubGlobal('localStorage', undefined);
    setChatDraftStorage(null); // 恢复缺省：无 localStorage 环境
    expect(loadChatDraft(1)).toBeNull();
    expect(() => saveChatDraft(1, { text: 'x', images: [] })).not.toThrow();
    expect(() => clearChatDraft(1)).not.toThrow();
    // 用例内恢复全局：setup afterEach 的 localStorage.clear() 依赖真实对象
    vi.unstubAllGlobals();
  });
});