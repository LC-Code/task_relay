import { useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent } from 'react';
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_PER_MSG } from '@taskrelay/shared';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import type { ChatDraftImage } from '../chat-draft';

/**
 * 聊天图片上传管线（共用 hook）：选图/Ctrl+V 粘贴截图 → 客户端粗筛（类型/单张 ≤5MB/
 * 条数 ≤3 上限）→ POST /api/uploads 预上传 → 待发送缩略图队列（随消息 image_ids 提交）。
 * AgentChatPanel（聊天面板）与会话中心「新建会话」表单共用，避免两处实现漂移。
 */

/** 已预上传、待随下一条消息发送的图片（previewUrl 空 = 环境不支持 object URL，回落文件名） */
export interface PendingImage {
  id: number;
  filename: string;
  previewUrl: string;
}

export interface UseChatImagesOptions {
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
  /** 错误汇点（错误码或 null；调用方自行转人话渲染——聊天面板与新建表单各有错误条）：
   *  pickImages 开头先发 null 清旧错，校验失败/上传失败发错误码 */
  onError?: (code: string | null) => void;
  /** 粘贴守卫：返回 true = 当前不可收图（只读会话/未选项目等），放行默认粘贴不动输入框 */
  blocked?: () => boolean;
}

export interface ChatImages {
  /** 待发送队列（缩略图条渲染源） */
  pendingImages: PendingImage[];
  /** 预上传进行中（调用方禁发送/提交按钮，防漏带未完成上传的图片） */
  uploading: boolean;
  pickImages: (files: File[]) => Promise<void>;
  /** 绑定 `<input type=file>` onChange：取文件 → pickImages；重置 input 允许重选同一文件 */
  onFilePicked: (e: ChangeEvent<HTMLInputElement>) => void;
  /** 绑定 textarea onPaste：剪贴板含图片 → 拦截默认粘贴走 pickImages；纯文本放行 */
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  /** 剔除待发送缩略图并回收其 object URL */
  removePendingImage: (index: number) => void;
  /** 清空队列并回收全部预览 URL（表单关闭/重开时调用；发送路径勿用——应 takeForSend 移交） */
  clearAll: () => void;
  /** 待发送图片 id（ref 直读，发送路径免状态时序依赖）；空数组 = 纯文本 */
  pendingIds: () => number[];
  /** 发送成功后按实发 id 精准清队（仅移除已随消息发出的条目——发送在途期间新入队的图
   *  保留在队列，下一条消息继续携带）：返回 被移除条目 id→预览 URL 种子表（所有权移交
   *  调用方——气泡缩略图免再 fetch，卸载不再回收） */
  takeForSend: (sentIds: number[]) => Record<number, string>;
  /** 草稿恢复种子（T-124）：恢复图入队（previewUrl 空 → 回落文件名占位）→ 异步经附件
   *  下载通道（GET /api/uploads/:id）重拉 blob 回填缩略图；拉取失败/环境不支持 object URL
   *  保持文件名占位（与无预览回落语义一致） */
  restore: (items: ChatDraftImage[]) => void;
}

export function useChatImages(opts: UseChatImagesOptions = {}): ChatImages {
  const api = opts.client ?? getDefaultClient();
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const [uploading, setUploading] = useState(false);
  const pendingRef = useRef<PendingImage[]>([]);
  pendingRef.current = pendingImages;
  const onErrorRef = useRef(opts.onError);
  onErrorRef.current = opts.onError;
  const blockedRef = useRef(opts.blocked);
  blockedRef.current = opts.blocked;
  // 上传批次代 token：clearAll（表单关闭/重开）bump 后，在途批次的迟到结果按旧代丢弃
  // （防清空后幽灵缩略图回填）；同时作并发守卫——同一时刻只允许一个上传批次
  const batchGenRef = useRef(0);
  const uploadingRef = useRef(false);

  // 卸载回收：仅回收仍归属本 hook 的预览 URL（发送时 takeForSend 已移交所有权的不在此列）
  useEffect(
    () => () => {
      for (const im of pendingRef.current) {
        if (im.previewUrl) URL.revokeObjectURL(im.previewUrl);
      }
    },
    [],
  );

  /** 选图上传：客户端粗筛（类型/单张 ≤5MB/条数 ≤3 上限）→ POST /api/uploads → 缩略图队列（随消息发送）。
   *  并发守卫：上一批次在途时拒绝新批次（upload_busy）——否则 room 按渲染滞后的队列长度
   *  计算，会超限入队、上传中标志提前翻假（提交漏图） */
  const pickImages = async (files: File[]): Promise<void> => {
    if (uploadingRef.current) {
      onErrorRef.current?.('upload_busy');
      return;
    }
    onErrorRef.current?.(null);
    const room = CHAT_IMAGE_MAX_PER_MSG - pendingRef.current.length;
    const accepted: File[] = [];
    for (const f of files) {
      if (!f.type.startsWith('image/')) {
        onErrorRef.current?.('not_image');
        continue;
      }
      if (f.size > CHAT_IMAGE_MAX_BYTES) {
        onErrorRef.current?.('image_too_large');
        continue;
      }
      accepted.push(f);
    }
    if (accepted.length > room) onErrorRef.current?.('image_cap');
    const batch = accepted.slice(0, Math.max(0, room));
    if (batch.length === 0) return;
    const gen = batchGenRef.current;
    uploadingRef.current = true;
    setUploading(true);
    try {
      for (const f of batch) {
        try {
          const up = await api.uploadImage(f, f.name || 'image.png');
          let previewUrl = '';
          try {
            if (typeof URL.createObjectURL === 'function') previewUrl = URL.createObjectURL(f);
          } catch {
            /* jsdom 等环境不支持 object URL → 无预览回落文件名 */
          }
          // 队列已被 clearAll 清空（表单已关/重开）→ 丢弃迟到结果并回收预览
          if (gen !== batchGenRef.current) {
            if (previewUrl) URL.revokeObjectURL(previewUrl);
            continue;
          }
          setPendingImages((prev) => (prev.some((im) => im.id === up.id) ? prev : [...prev, { id: up.id, filename: up.filename, previewUrl }]));
        } catch (err) {
          onErrorRef.current?.(err instanceof ApiError ? err.code : 'upload_failed');
        }
      }
    } finally {
      uploadingRef.current = false;
      setUploading(false);
    }
  };

  const onFilePicked = (e: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // 允许重选同一文件（否则 change 不再触发）
    if (files.length > 0) void pickImages(files);
  };

  /** Ctrl+V 粘贴截图：剪贴板含图片文件 → 拦截默认粘贴（防占位文本插进输入框）走统一
   *  选图上传管线（类型/大小/条数校验同源）；纯文本粘贴不动（默认行为自然落回 textarea） */
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (blockedRef.current?.() === true) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length === 0) return;
    e.preventDefault();
    void pickImages(files);
  };

  const removePendingImage = (index: number): void => {
    setPendingImages((prev) => {
      const target = prev[index];
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
  };

  const pendingIds = (): number[] => pendingRef.current.map((im) => im.id);

  const clearAll = (): void => {
    batchGenRef.current += 1; // 在途批次结果改判迟到（丢弃+回收预览）
    for (const im of pendingRef.current) {
      if (im.previewUrl) URL.revokeObjectURL(im.previewUrl);
    }
    pendingRef.current = [];
    setPendingImages([]);
  };

  /** 发送成功善后：仅移除已实发的条目（发送在途期间新入队的图保留，下一条消息携带），
   *  其预览 URL 所有权移交调用方（气泡缩略图种子；卸载回收不再触碰） */
  const takeForSend = (sentIds: number[]): Record<number, string> => {
    if (sentIds.length === 0) return {};
    const idSet = new Set(sentIds);
    const seeds: Record<number, string> = {};
    for (const im of pendingRef.current) {
      if (idSet.has(im.id) && im.previewUrl) seeds[im.id] = im.previewUrl;
    }
    if (Object.keys(seeds).length === 0) return {};
    const rest = pendingRef.current.filter((im) => !idSet.has(im.id));
    pendingRef.current = rest; // 同步清（移交所有权后卸载回收不再触碰这些 URL）
    setPendingImages(rest);
    return seeds;
  };

  /** 草稿恢复种子（T-124）：入队 + 异步重拉预览。入队同步去重（同 id 不重复入队——
   *  挂载恢复 effect 重复触发不致双缩略图）；回填时队列已无该条目（用户移除/已随消息
   *  发出）→ 回收拉到的 URL 防泄漏 */
  const restore = (items: ChatDraftImage[]): void => {
    // 校验 + id 去重（种子表理论无重复 id；防御重复入队双缩略图）
    const seen = new Set<number>();
    const fresh: ChatDraftImage[] = [];
    for (const im of items) {
      if (Number.isInteger(im.id) && im.id > 0 && typeof im.filename === 'string' && im.filename.length > 0 && !seen.has(im.id)) {
        seen.add(im.id);
        fresh.push({ id: im.id, filename: im.filename });
      }
    }
    if (fresh.length === 0) return;
    setPendingImages((prev) => {
      const add = fresh.filter((im) => !prev.some((existing) => existing.id === im.id));
      if (add.length === 0) return prev;
      return [...prev, ...add.map((im) => ({ id: im.id, filename: im.filename, previewUrl: '' }))];
    });
    for (const im of fresh) {
      void api
        .fetchUpload(im.id)
        .then((blob) => {
          let previewUrl = '';
          try {
            if (typeof URL.createObjectURL === 'function') previewUrl = URL.createObjectURL(blob);
          } catch {
            /* jsdom 等环境不支持 object URL → 无预览回落文件名 */
          }
          if (!previewUrl) return;
          if (!pendingRef.current.some((existing) => existing.id === im.id)) {
            URL.revokeObjectURL(previewUrl);
            return;
          }
          setPendingImages((prev) => prev.map((existing) => (existing.id === im.id && existing.previewUrl === '' ? { ...existing, previewUrl } : existing)));
        })
        .catch(() => undefined); // 拉取失败（如建任务转存后 404）→ 保持文件名占位
    }
  };

  return { pendingImages, uploading, pickImages, onFilePicked, onPaste, removePendingImage, clearAll, pendingIds, takeForSend, restore };
}
