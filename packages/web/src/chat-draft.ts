/**
 * 聊天输入草稿持久化（T-124）：按会话 id 把输入框半写文本 + 待发送图片（id+文件名）
 * 存 localStorage，切页返回同机恢复（不做跨设备同步）。零 Hub/协议改动。
 *
 * 存储形态：单键 JSON map `{ order, drafts }`——order 为会话 id 写入序（LRU touch 序），
 * drafts 为会话 id 字符串键 → 草稿。单键而非每会话一键：LRU 裁剪天然有序、键数不膨胀；
 * 写入即 touch（移序尾），超过上限淘汰最旧会话草稿。
 *
 * 空草稿（文本 trim 后为空且无图片）不存键直接移除——空对象无恢复价值且白占 LRU 槽位。
 * 一切读写 best-effort：存储不可用（隐私模式/配额满）静默降级为无草稿，不抛错
 * （草稿是体验增强，不得反噬面板渲染）。
 *
 * 存储抽象（与 ApiClient 注入同惯例）：缺省走全局 localStorage；测试经
 * `setChatDraftStorage` 注入内存替身做用例级隔离（jsdom 全局 localStorage 的跨用例
 * 清理可靠性不足，模块内引用易受残留污染）。
 */

/** 待恢复图片种子（预上传已落 Hub，仅缺本地预览——缩略图经附件下载通道重拉） */
export interface ChatDraftImage {
  id: number;
  filename: string;
}

/** 会话输入草稿：半写文本 + 待发送图片种子 */
export interface ChatDraft {
  text: string;
  images: ChatDraftImage[];
}

/** 草稿存储接口（localStorage 子集）：注入替身与缺省实现同契约 */
export interface ChatDraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** LRU 上限：防无限会话草稿膨胀 localStorage 配额 */
export const CHAT_DRAFT_MAX_SESSIONS = 20;

const STORAGE_KEY = 'taskrelay.chat-draft.v1';

let storageOverride: ChatDraftStorage | null = null;

/** 测试注入入口：注入存储替身（内存假实现）；传 null 恢复缺省 localStorage */
export function setChatDraftStorage(storage: ChatDraftStorage | null): void {
  storageOverride = storage;
}

function getStorage(): ChatDraftStorage | null {
  if (storageOverride !== null) return storageOverride;
  // 非浏览器环境（SSR/无 window）无草稿存储 → 静默无草稿
  return typeof localStorage === 'undefined' ? null : localStorage;
}

interface DraftStore {
  /** 会话 id 写入序（尾 = 最近写入；LRU 淘汰从头） */
  order: number[];
  drafts: Record<string, ChatDraft>;
}

/** 空存储工厂：readStore 空分支必须返回新对象——save 会就地修改返回值，共享常量会被污染成残留源 */
function emptyStore(): DraftStore {
  return { order: [], drafts: {} };
}

/** 草稿形状净化：text 字符串 + images 数组（id 正整数、filename 字符串）；不合法条目剔除 */
function sanitizeDraft(value: unknown): ChatDraft | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as { text?: unknown; images?: unknown };
  if (typeof raw.text !== 'string') return null;
  const images: ChatDraftImage[] = [];
  if (Array.isArray(raw.images)) {
    for (const im of raw.images) {
      if (typeof im !== 'object' || im === null) continue;
      const entry = im as { id?: unknown; filename?: unknown };
      if (typeof entry.id === 'number' && Number.isInteger(entry.id) && entry.id > 0 && typeof entry.filename === 'string') {
        images.push({ id: entry.id, filename: entry.filename });
      }
    }
  }
  return { text: raw.text, images };
}

/** 读存储 + 全量净化：损坏 JSON / 形状不符 → 空存储（脏数据防御） */
function readStore(): DraftStore {
  const storage = getStorage();
  if (storage === null) return emptyStore();
  let raw: string | null = null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return emptyStore();
  }
  if (raw === null) return emptyStore();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyStore();
  }
  if (typeof parsed !== 'object' || parsed === null) return emptyStore();
  const obj = parsed as { order?: unknown; drafts?: unknown };
  if (!Array.isArray(obj.order) || typeof obj.drafts !== 'object' || obj.drafts === null) return emptyStore();
  const order = obj.order.filter((id): id is number => typeof id === 'number' && Number.isInteger(id));
  const drafts: Record<string, ChatDraft> = {};
  for (const [key, value] of Object.entries(obj.drafts as Record<string, unknown>)) {
    const draft = sanitizeDraft(value);
    if (draft !== null) drafts[key] = draft;
  }
  return { order, drafts };
}

function writeStore(store: DraftStore): void {
  const storage = getStorage();
  if (storage === null) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* 隐私模式/配额满：草稿 best-effort，静默降级 */
  }
}

/** 移除会话草稿键（含 LRU 序同步） */
function removeKey(store: DraftStore, sessionId: number): void {
  const key = String(sessionId);
  delete store.drafts[key];
  store.order = store.order.filter((id) => String(id) !== key);
}

/** 保存会话草稿：空草稿 = 移除键；写入即 LRU touch（移序尾），超上限淘汰最旧 */
export function saveChatDraft(sessionId: number, draft: ChatDraft): void {
  const store = readStore();
  removeKey(store, sessionId);
  if (draft.text.trim() !== '' || draft.images.length > 0) {
    store.drafts[String(sessionId)] = { text: draft.text, images: draft.images.map((im) => ({ id: im.id, filename: im.filename })) };
    store.order.push(sessionId);
    while (store.order.length > CHAT_DRAFT_MAX_SESSIONS) {
      const evicted = store.order.shift();
      if (evicted !== undefined) removeKey(store, evicted);
    }
  }
  // 空草稿分支：回写移除结果（该会话原有草稿被清；存储本就无键时落空 store，无恢复价值）
  writeStore(store);
}

/** 读取会话草稿；无草稿 / 形状损坏 → null */
export function loadChatDraft(sessionId: number): ChatDraft | null {
  const draft = readStore().drafts[String(sessionId)];
  // 返回副本：调用方（挂载恢复/节流投影）就地修改不污染存储形态
  return draft === undefined ? null : { text: draft.text, images: draft.images.map((im) => ({ id: im.id, filename: im.filename })) };
}

/** 清除会话草稿（发送成功善后；键不存在无操作） */
export function clearChatDraft(sessionId: number): void {
  const store = readStore();
  if (store.drafts[String(sessionId)] === undefined && !store.order.some((id) => String(id) === String(sessionId))) return;
  removeKey(store, sessionId);
  writeStore(store);
}