import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_PER_MSG, CHAT_TEXT_MAX } from '@taskrelay/shared';
import { Icon } from './Icon';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { Markdown } from './Markdown';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { chatErrorText } from '../constants';
import { useWsStore } from '../ws/context';
import { detectChatSummarySettlement, type ChatSummarySettled } from './chatSummary';
import type { ChatMessage, ChatSession } from '../api/types';

export type { ChatSummarySettled } from './chatSummary';

/**
 * Agent 沟通面板（需求沟通聊天）：新建任务对话框侧栏。
 * 实时性（P1）：`chat.event` 帧（USER_PUSH 第 8 帧）→ 按消息 id 去重合并，亚秒级到达；
 * REST 全量轮询保留作断线重连校准/降级兜底（会话消息量小，2s 间隔）。
 * 总结元回合终态监测：summarizeFromId（请求行 id）之后的 summary 行 = 成功（携 session.summary）；
 * 请求行 failed = 失败（error 码转中文指引）；经 onSummarySettled 回调对话框层回填表单。
 * chat.event 不携带 session.summary → 帧到达后立即 REST 校准一轮（合并先行动，校准兜终态）。
 * 图片收发：选图/粘贴截图 → POST /api/uploads 预上传 → 随消息 image_ids 发送（≤3 张/条）；
 * 气泡缩略图经 GET /api/uploads/:id 取 blob 显示、点击入灯箱（复用 .lightbox 样式族）；
 * 建任务转存后 uploads 行删除 → 拉取 404 回落文件名占位。
 */

/** 已预上传、待随下一条消息发送的图片（previewUrl 空 = 环境不支持 object URL，回落文件名） */
interface PendingImage {
  id: number;
  filename: string;
  previewUrl: string;
}

export interface AgentChatPanelProps {
  session: ChatSession;
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
  /** 收起面板（会话保留，可再展开）；缺省不渲染 ✕（移动端全屏已有顶栏 ‹ 返回，叉冗余） */
  onClose?: () => void;
  /** 对话框层「从对话生成」点击后设置的总结请求行 id；null/undefined = 无进行中的总结 */
  summarizeFromId?: number | null;
  onSummarySettled?: (result: ChatSummarySettled) => void;
  /** 轮询间隔毫秒（缺省 2000；测试注入小值加速） */
  pollIntervalMs?: number;
}

const DEFAULT_POLL_MS = 2000;

export function AgentChatPanel({
  session,
  client,
  onClose,
  summarizeFromId,
  onSummarySettled,
  pollIntervalMs = DEFAULT_POLL_MS,
}: AgentChatPanelProps): ReactElement {
  const api = client ?? getDefaultClient();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // 会话状态以轮询回写为准（他端建任务关会话等场景面板即时反映只读态；创建时快照仅初值）
  const [sess, setSess] = useState<ChatSession>(session);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 图片收发状态：待发送队列（已预上传）/ 上传中 / 气泡缩略图 URL / 灯箱
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attUrls, setAttUrls] = useState<Record<number, string | null>>({});
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 每个附件 id 只拉取一次（含发送时本地预览种子——同内容免再 fetch）
  const attFetchRef = useRef<Set<number>>(new Set());
  const pendingRef = useRef<PendingImage[]>([]);
  pendingRef.current = pendingImages;
  const attUrlsRef = useRef<Record<number, string | null>>({});
  attUrlsRef.current = attUrls;
  // 卸载时回收全部 object URL（缩略图/预览；removePendingImage 单独回收）
  useEffect(
    () => () => {
      for (const url of Object.values(attUrlsRef.current)) {
        if (url) URL.revokeObjectURL(url);
      }
      for (const im of pendingRef.current) {
        if (im.previewUrl) URL.revokeObjectURL(im.previewUrl);
      }
    },
    [],
  );
  // 回调/追踪 id 经 ref 读取：轮询 effect 不因父层渲染频率重建（避免 setInterval 抖动）
  const summarizeFromIdRef = useRef<number | null>(summarizeFromId ?? null);
  summarizeFromIdRef.current = summarizeFromId ?? null;
  const settledRef = useRef(false);
  const onSummarySettledRef = useRef(onSummarySettled);
  onSummarySettledRef.current = onSummarySettled;
  // 父层 session prop 状态下降沿（active→closed，如会话页显式「结束」）→ 本地立即转只读，
  // 不等下一轮轮询（2s 延迟内输入框仍可键入，结束操作应即时生效）
  const sessionStatusRef = useRef(session.status);
  useEffect(() => {
    if (sessionStatusRef.current === 'active' && session.status === 'closed') {
      setSess((prev) => (prev.id === session.id && prev.status === 'active' ? { ...prev, status: 'closed' } : prev));
    }
    sessionStatusRef.current = session.status;
  }, [session]);
  // 轮询 tick 句柄（chat.event 帧到达后触发一轮校准；卸载/重建时复位为 no-op）
  const tickRef = useRef<() => void>(() => undefined);
  // 新的总结请求 → 重置终态监测（同一请求只回调一次）
  useEffect(() => {
    settledRef.current = false;
  }, [summarizeFromId]);

  useEffect(() => {
    let alive = true;
    // 总结终态判定走共享纯函数（chatSummary.ts，与移动端对话框轮询同源）
    const detectSummary = (res: { session: ChatSession; messages: ChatMessage[] }): void => {
      const fromId = summarizeFromIdRef.current;
      if (fromId === null || settledRef.current) return;
      const result = detectChatSummarySettlement(res, fromId);
      if (result) {
        settledRef.current = true;
        onSummarySettledRef.current?.(result);
      }
    };
    const tick = async (): Promise<void> => {
      try {
        const res = await api.getChatSession(session.id);
        if (!alive) return;
        setMessages(res.messages);
        setSess(res.session);
        setPollError(null);
        detectSummary(res);
      } catch (err) {
        if (alive) setPollError(err instanceof ApiError ? err.code : 'poll_failed');
      }
    };
    tickRef.current = () => {
      void tick();
    };
    void tick();
    const timer = setInterval(() => {
      void tick();
    }, pollIntervalMs);
    return () => {
      alive = false;
      clearInterval(timer);
      tickRef.current = () => undefined;
    };
  }, [api, session.id, pollIntervalMs]);

  // chat.event 实时帧（P1 第 8 帧）：按消息 id 去重合并（已存在=状态推进替换，不存在=追加排序），
  // 随后立即 REST 校准一轮（summary 终态判定依赖 session.summary，帧载荷不携带）
  const store = useWsStore();
  useEffect(() => {
    if (!store) return;
    return store.onFrame((frame) => {
      if (typeof frame !== 'object' || frame === null) return;
      const f = frame as { type?: unknown; session_id?: unknown; message?: unknown };
      if (f.type !== 'chat.event' || f.session_id !== session.id) return;
      const msg = f.message as ChatMessage | undefined;
      if (!msg || typeof msg.id !== 'number') return;
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === msg.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = msg;
          return next;
        }
        return [...prev, msg].sort((a, b) => a.id - b.id);
      });
      tickRef.current();
    });
  }, [store, session.id]);

  // 气泡缩略图 URL：消息附件 → fetchUpload blob → objectURL（null=拉取失败，如建任务转存后 404 → 占位）
  useEffect(() => {
    for (const m of messages) {
      for (const a of m.attachments ?? []) {
        if (attFetchRef.current.has(a.id)) continue;
        attFetchRef.current.add(a.id);
        void api
          .fetchUpload(a.id)
          .then((blob) => setAttUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: URL.createObjectURL(blob) })))
          .catch(() => setAttUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: null })));
      }
    }
  }, [messages, api]);

  // 新消息/思考态 → 滚到底部（chat-messages 容器内滚动）；依赖末条 id 而非长度：
  // 轮询整组替换时长度可能不变（pending→replied 同帧），长度依赖会漏滚
  const visible = messages.filter((m) => m.kind === 'message');
  const pending = visible.some((m) => m.status === 'pending');
  const lastVisibleId = visible.length > 0 ? visible[visible.length - 1].id : null;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastVisibleId, pending]);

  // 灯箱序列 = 全部可见消息中已加载 URL 的附件（按消息序；跨消息翻页）
  const lightboxImages: LightboxImage[] = [];
  for (const m of visible) {
    for (const a of m.attachments ?? []) {
      const url = attUrls[a.id];
      if (url) lightboxImages.push({ id: a.id, url, alt: a.filename });
    }
  }

  const send = async (content: string, imageIds?: number[]): Promise<void> => {
    if (sending || pending || sess.status === 'closed') return;
    setSending(true);
    setSendError(null);
    try {
      const msg = await api.postChatMessage(session.id, content, imageIds);
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      // 发送成功 → 本地预览种子接管缩略图（同内容免再 fetch），清空待发送队列（所有权移交，不回收 URL）
      if (imageIds && imageIds.length > 0 && pendingRef.current.length > 0) {
        const seeds: Record<number, string> = {};
        for (const im of pendingRef.current) {
          if (im.previewUrl) {
            attFetchRef.current.add(im.id);
            seeds[im.id] = im.previewUrl;
          }
        }
        if (Object.keys(seeds).length > 0) setAttUrls((prev) => ({ ...prev, ...seeds }));
        setPendingImages([]);
      }
    } catch (err) {
      setSendError(err instanceof ApiError ? err.code : 'send_failed');
    } finally {
      setSending(false);
    }
  };

  const submitContent = (): void => {
    const content = input.trim();
    // 纯图消息合法（content 空 + 带图）；上传中禁发（避免漏带未完成上传的图片）
    if ((!content && pendingImages.length === 0) || sending || pending || uploading) return;
    setInput('');
    void send(content, pendingImages.length > 0 ? pendingImages.map((im) => im.id) : undefined);
  };

  const onSubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    submitContent();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitContent();
    }
  };

  /** 选图上传：客户端粗筛（类型/单张 ≤5MB/条数 ≤3 上限）→ POST /api/uploads → 缩略图队列（随消息发送） */
  const pickImages = async (files: File[]): Promise<void> => {
    setSendError(null);
    const room = CHAT_IMAGE_MAX_PER_MSG - pendingImages.length;
    const accepted: File[] = [];
    for (const f of files) {
      if (!f.type.startsWith('image/')) {
        setSendError('not_image');
        continue;
      }
      if (f.size > CHAT_IMAGE_MAX_BYTES) {
        setSendError('image_too_large');
        continue;
      }
      accepted.push(f);
    }
    if (accepted.length > room) setSendError('image_cap');
    const batch = accepted.slice(0, Math.max(0, room));
    if (batch.length === 0) return;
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
          setPendingImages((prev) => (prev.some((im) => im.id === up.id) ? prev : [...prev, { id: up.id, filename: up.filename, previewUrl }]));
        } catch (err) {
          setSendError(err instanceof ApiError ? err.code : 'upload_failed');
        }
      }
    } finally {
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
    if (sess.status === 'closed') return;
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

  const openLightbox = (attId: number): void => {
    const idx = lightboxImages.findIndex((im) => im.id === attId);
    if (idx >= 0) setLightboxIndex(idx);
  };

  const closed = sess.status === 'closed';
  const canSubmit = !closed && !sending && !pending && !uploading && (input.trim() !== '' || pendingImages.length > 0);

  return (
    <div className="chat-panel" data-testid="chat-panel" aria-label="Agent 沟通">
      <div className="chat-header">
        <div className="chat-header-text">
          <h3>
            <Icon name="messages-square" />
            Agent 沟通
          </h3>
          <p className="field-hint">与 Agent 对话澄清需求、确认方案（可发送图片辅助说明）；沟通后可用描述框上方「从对话生成」回填标题与描述，对话记录与图片将作为任务起始上下文</p>
        </div>
        {onClose ? (
          <button type="button" className="modal-close" data-testid="chat-close" aria-label="收起沟通面板" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        ) : null}
      </div>

      <div className="chat-messages" data-testid="chat-messages" ref={scrollRef}>
        {visible.length === 0 ? (
          <p className="hint chat-empty">说说你的大致想法，例如「我想给报表页加导出功能，不确定 CSV 还是 Excel 合适」，Agent 会帮你澄清需求、确认方案；也可点「图片」或 Ctrl+V 粘贴截图辅助说明</p>
        ) : (
          visible.map((m) => (
            <div key={m.id} className={`chat-msg chat-msg-${m.role}`} data-testid={`chat-msg-${m.role}`}>
              {/* Agent 回复以共享 Markdown 组件渲染（P1；```svg 围栏 → 线框图）；用户消息保持纯文本 + 图片缩略图 */}
              {m.role === 'agent' ? (
                <div className="chat-bubble chat-bubble-md">
                  <Markdown content={m.content} />
                </div>
              ) : (
                <div className="chat-bubble">
                  {m.content}
                  {(m.attachments?.length ?? 0) > 0 ? (
                    <div className="chat-msg-images" data-testid="chat-msg-images">
                      {m.attachments?.map((a) => {
                        const url = attUrls[a.id];
                        if (url) {
                          return (
                            <button
                              key={a.id}
                              type="button"
                              className="chat-thumb-btn"
                              aria-label={`放大 ${a.filename}`}
                              data-testid={`chat-thumb-${a.id}`}
                              onClick={() => openLightbox(a.id)}
                            >
                              <img className="chat-thumb" role="img" src={url} alt={a.filename} />
                            </button>
                          );
                        }
                        return url === null ? (
                          <span key={a.id} className="img-fallback" title={a.filename} data-testid={`chat-thumb-gone-${a.id}`}>
                            {a.filename}
                          </span>
                        ) : (
                          <span key={a.id} className="hint chat-thumb-loading">
                            图片加载中…
                          </span>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              )}
              {m.status === 'failed' ? (
                <div className="chat-msg-error" role="alert" data-testid="chat-msg-error">
                  <span>{chatErrorText(m.error)}</span>
                  <button
                    type="button"
                    data-testid="chat-resend"
                    disabled={pending || closed}
                    onClick={() => void send(m.content, m.attachments?.map((a) => a.id))}
                  >
                    <Icon name="rotate-ccw" />
                    重发
                  </button>
                </div>
              ) : null}
            </div>
          ))
        )}
        {pending ? (
          <div className="chat-msg chat-msg-agent" data-testid="chat-pending">
            <div className="chat-bubble chat-thinking">Agent 正在思考…</div>
          </div>
        ) : null}
      </div>

      {pollError ? (
        <p className="form-error server-error" data-testid="chat-poll-error">
          连接异常：{chatErrorText(pollError)}
        </p>
      ) : null}
      {sendError && !pending ? (
        <p className="form-error server-error" data-testid="chat-send-error">
          {chatErrorText(sendError)}
        </p>
      ) : null}

      <form className="chat-input-row" onSubmit={onSubmit} data-testid="chat-form" noValidate>
        {/* 相册添加格形态：缩略图格 + 虚线占位格同排（占位格即图片入口，替代原独立图片按钮；
            上限/关闭/上传中禁用逻辑沿用原图片按钮）；发送按钮移入输入框同行右侧 */}
        <div className="img-tiles" data-testid="chat-pending-images">
          {pendingImages.map((im, i) => (
            <span key={im.id} className="img-tile">
              {im.previewUrl ? <img src={im.previewUrl} alt={im.filename} /> : <span className="img-fallback">{im.filename}</span>}
              <button type="button" aria-label={`移除 ${im.filename}`} data-testid={`chat-pending-remove-${i}`} onClick={() => removePendingImage(i)}>
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
          <button
            type="button"
            className="img-add-tile"
            data-testid="chat-image-pick"
            disabled={closed || uploading || pendingImages.length >= CHAT_IMAGE_MAX_PER_MSG}
            aria-label="发送图片"
            title={`发送图片或 Ctrl+V 粘贴截图（每条 ≤${CHAT_IMAGE_MAX_PER_MSG} 张、单张 ≤5MB）`}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name={uploading ? 'clock' : 'image-plus'} size={20} />
            <span>{uploading ? '上传中…' : '图片'}</span>
            <span className="img-add-hint">点击或 Ctrl+V</span>
          </button>
          <input
            ref={fileInputRef}
            data-testid="chat-image-input"
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={onFilePicked}
          />
        </div>
        <div className="chat-send-line">
          <textarea
            data-testid="chat-input"
            aria-label="聊天内容"
            value={input}
            rows={3}
            maxLength={CHAT_TEXT_MAX}
            placeholder={closed ? '会话已结束（已由其创建任务）' : pending ? '等待 Agent 回复…' : '输入你的问题或补充（Enter 发送，Shift+Enter 换行）'}
            disabled={closed || sending}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <button type="submit" data-testid="chat-send" disabled={!canSubmit}>
            <Icon name="send" />
            {sending ? '发送中…' : '发送'}
          </button>
        </div>
      </form>

      {lightboxIndex !== null && lightboxImages[lightboxIndex] ? (
        <ImageLightbox
          images={lightboxImages}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
          testId="chat-image-lightbox"
          label="聊天图片预览"
        />
      ) : null}
    </div>
  );
}