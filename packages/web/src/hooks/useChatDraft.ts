import { useEffect, useRef } from 'react';
import { loadChatDraft, saveChatDraft, type ChatDraftImage } from '../chat-draft';

/**
 * 聊天输入草稿持久化编排（T-124）：挂载按会话 id 恢复待发送图种子（文本恢复在组件
 * useState 初始化器同步完成，避免空输入框闪帧）+ 输入/图片队列变化节流 300ms 写 localStorage
 * + 卸载 flush（切页瞬间未落盘的末次输入不丢）。
 *
 * 状态限定由调用方经 `enabled` 表达（可输入态 = 进行中/复活态；已结束会话与草稿态面板
 * 不传 true → 不存不恢复）。storage 读写本体在 `chat-draft.ts`（含 LRU 上限与脏数据防御）。
 */

/** 节流写入间隔毫秒：输入停顿 300ms 才落盘（键入过程不逐键写 localStorage） */
export const CHAT_DRAFT_SAVE_DEBOUNCE_MS = 300;

export interface UseChatDraftOptions {
  /** 会话 id；null = 草稿态（会话未建，无 id 可存） */
  sessionId: number | null;
  /** 可输入态守卫：false（已结束会话）时不存不恢复 */
  enabled: boolean;
  /** 输入框文本 */
  text: string;
  /** 待发送图片队列投影（id+文件名；预览 URL 不入草稿） */
  images: ChatDraftImage[];
  /** 挂载恢复种子入口（useChatImages.restore：入队 + 附件通道重拉缩略图） */
  onRestoreImages: (items: ChatDraftImage[]) => void;
}

export function useChatDraftPersistence(opts: UseChatDraftOptions): void {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  // 未落盘的末次快照（卸载 flush 源）；null = 无待写（已落盘或不可存态）
  const pendingRef = useRef<{ sessionId: number; text: string; images: ChatDraftImage[] } | null>(null);
  // 图片投影序列化作依赖：数组每渲染新引用，直接进依赖会令每次无关渲染重置节流定时器
  const imagesKey = opts.images.map((im) => im.id).join(',');

  // 挂载恢复：仅一次（面板随 key=会话 id 重挂载切换会话；同实例状态切换不重恢复）
  useEffect(() => {
    const { sessionId, enabled, onRestoreImages } = optsRef.current;
    if (sessionId === null || !enabled) return;
    const draft = loadChatDraft(sessionId);
    if (draft !== null && draft.images.length > 0) onRestoreImages(draft.images);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 挂载语义：恢复只跑一次
  }, []);

  // 节流保存：变化后停顿 300ms 落盘；清理仅撤定时器（快照留待卸载 flush）
  useEffect(() => {
    const { sessionId, enabled, text, images } = optsRef.current;
    if (sessionId === null || !enabled) {
      pendingRef.current = null; // 不可存态：不留快照（卸载不写回）
      return;
    }
    pendingRef.current = { sessionId, text, images };
    const timer = window.setTimeout(() => {
      pendingRef.current = null;
      saveChatDraft(sessionId, { text, images });
    }, CHAT_DRAFT_SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [opts.text, imagesKey, opts.sessionId, opts.enabled]);

  // 卸载 flush：切页卸载时同步写末次快照（防「键入 <300ms 即切页」丢草稿）
  useEffect(
    () => () => {
      const snap = pendingRef.current;
      if (snap !== null) saveChatDraft(snap.sessionId, { text: snap.text, images: snap.images });
    },
    [],
  );
}