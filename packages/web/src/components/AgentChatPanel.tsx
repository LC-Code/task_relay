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
import { Icon, type IconName } from './Icon';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { Markdown } from './Markdown';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { CHAT_INJECT_STATE_LABELS, CHAT_INJECT_VERDICT_LABELS, CHAT_MILESTONE_LABELS, chatErrorText } from '../constants';
import { useWsStore } from '../ws/context';
import { detectChatSummarySettlement, type ChatSummarySettled } from './chatSummary';
import { useCopyFeedback } from '../clipboard';
import type { ChatMessage, ChatSession, ChatSummary } from '../api/types';

export type { ChatSummarySettled } from './chatSummary';

/**
 * 总结展示视图（T-83 对话框场景，父层单源下发）：running=总结进行中（聊天流尾部 loading
 * 提示气泡）；done=成功（「已回填标题与描述」提示 + 创建信息 Markdown 卡：标题/描述渲染、
 * 一键复制、重新生成入口）；error=失败（错误提示 + 重试入口）。
 * undefined = 无总结流（会话中心等场景零渲染，保持既有形态）。
 */
export type ChatSummaryView =
  | { phase: 'running' }
  | { phase: 'done'; summary: ChatSummary }
  | { phase: 'error'; error: string };

/**
 * Agent 沟通面板（需求沟通聊天）：新建任务对话框侧栏 / 会话中心右列。
 * 草稿态（T-α）：session=null = 面板已开、会话未建——只开合不建库，首条消息经
 *  onFirstSend 由父层调原子建会话接口（建会话+落首条+派发一步完成，零孤儿）；
 *  成功后父层绑定会话并以 key 重挂载本组件为绑定态（消息经首轮轮询上屏）。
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
  /** 会话；null = 草稿态（面板已开、会话未建，首条消息经 onFirstSend 原子建会话） */
  session: ChatSession | null;
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
  /** 收起面板（会话保留，可再展开）；缺省不渲染 ✕（移动端全屏已有顶栏 ‹ 返回，叉冗余） */
  onClose?: () => void;
  /** 对话框层「从对话生成」点击后设置的总结请求行 id；null/undefined = 无进行中的总结 */
  summarizeFromId?: number | null;
  onSummarySettled?: (result: ChatSummarySettled) => void;
  /** 轮询间隔毫秒（缺省 2000；测试注入小值加速） */
  pollIntervalMs?: number;
  /** 草稿态首条消息发送（父层调原子建会话接口并绑定会话）：成功 resolve 后本组件随父层
   *  key 重挂载为绑定态；抛 ApiError → 面板显示错误码文案（输入回填可重试，不丢内容） */
  onFirstSend?: (content: string, imageIds?: number[]) => Promise<void>;
  /** 草稿态项目未选 → 输入禁用（提示先选项目；发出首条消息前项目可切换） */
  draftProjectId?: number | null;
  /** 草稿态轻提示：同项目已有进行中会话 → 顶部一行「去会话中心继续」链接（不阻断新建） */
  hasExistingActive?: boolean;
  /** 复活草稿态（T-80 接续复活）：会话非空（converted 归档）但首条消息改走 onFirstSend
   *  （父层调复活端点：converted→active+落首条原子完成）——历史消息照常轮询展示、输入可发；
   *  成功后父层以复活后的 active 会话更新 session，本组件同 id 平滑转为绑定态 */
  reviveOnFirstSend?: boolean;
  /** 头部徽章（T-80 接续聊天继承/降级提示）：tone=reuse 绿「将复用源会话」/ new 灰蓝「新建会话」；
   *  title 悬停展开完整原因。缺省不渲染（会话中心等场景无此语义） */
  headerBadge?: { tone: 'reuse' | 'new'; text: string; title?: string };
  /** 草稿态头部动作（T-81「改用已有会话」入口）：仅草稿态（session=null）渲染于面板头部；
   *  绑定后父层不再传——与「已发起沟通即锁定」语义一致（绑定会话不可更换）。
   *  disabled=true（项目未选）时置灰 + disabledTitle 悬停指引 */
  draftPickAction?: { label: string; onClick: () => void; disabled?: boolean; disabledTitle?: string };
  /** 总结展示视图（T-83）：undefined = 无总结流（会话中心等场景零渲染） */
  summaryView?: ChatSummaryView;
  /** 重新生成总结（创建信息卡「↻ 重新生成」/ 失败提示重试入口；父层 handleSummarize） */
  onRegenerateSummary?: () => void;
}

const DEFAULT_POLL_MS = 2000;

/** 任务进度里程碑图标（T-γ）：milestone → Icon 名（icons.gen 清单内）；无/未知 → sparkles */
const PROGRESS_ICONS: Record<string, IconName> = {
  started: 'clock',
  complete: 'check-check',
  failed: 'circle-x',
  cancelled: 'ban',
};

/** 指令注入生命周期图标（T-δ）：inject_state → Icon 名；无/未知 → sparkles */
const INJECT_ICONS: Record<string, IconName> = {
  judging: 'sparkles',
  queued: 'clock',
  injected: 'check-check',
  dropped: 'circle-x',
  ignored: 'ban',
};

/** 判定意图分类图标（T-δ verdict.verdict → Icon 名）：send=建议注入/提问=对话/无关=叉 */
const VERDICT_ICONS: Record<string, IconName> = {
  task_instruction: 'send',
  task_question: 'messages-square',
  irrelevant: 'circle-x',
  unclear: 'sparkles',
};

export function AgentChatPanel({
  session,
  client,
  onClose,
  summarizeFromId,
  onSummarySettled,
  pollIntervalMs = DEFAULT_POLL_MS,
  onFirstSend,
  draftProjectId = null,
  hasExistingActive = false,
  reviveOnFirstSend = false,
  headerBadge,
  draftPickAction,
  summaryView,
  onRegenerateSummary,
}: AgentChatPanelProps): ReactElement {
  const api = client ?? getDefaultClient();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // 会话状态以轮询回写为准（他端建任务关会话等场景面板即时反映只读态；创建时快照仅初值）
  const [sess, setSess] = useState<ChatSession | null>(session);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  // T-δ 注入确认：单卡在途防抖（禁双击/并发确认）+ 卡内错误行（保留在其他卡片外）
  const [injectBusyId, setInjectBusyId] = useState<number | null>(null);
  const [injectError, setInjectError] = useState<{ messageId: number; code: string } | null>(null);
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
  const draft = session === null;
  const draftNoProject = draft && draftProjectId === null;
  // 复活草稿态（T-80）：会话非空（converted 归档）但首条消息改走 onFirstSend（父层复活端点）——
  // 只读守卫按可发处理（历史照常展示，输入/选图可用）；成功后父层更新 session 为 active 平滑转绑定态
  const reviveMode = reviveOnFirstSend && session !== null;
  const sessionId = session?.id ?? null;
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
  const onFirstSendRef = useRef(onFirstSend);
  onFirstSendRef.current = onFirstSend;
  // 父层 session prop 状态变化即时镜像（T-80 起双向）：下降沿（active→converted/closed，如任务
  // 终态归档或会话页显式「结束」）→ 本地立即转只读，不等下一轮轮询（2s 延迟内输入框仍可键入，
  // 结束操作应即时生效）；上升沿（converted→active，接续复活成功父层回写）→ 立即解除只读
  const sessionStatusRef = useRef(session?.status);
  useEffect(() => {
    if (session && sessionStatusRef.current !== session.status) {
      setSess((prev) => (prev && prev.id === session.id && prev.status !== session.status ? { ...prev, status: session.status } : prev));
    }
    sessionStatusRef.current = session?.status;
  }, [session]);
  // 轮询 tick 句柄（chat.event 帧到达后触发一轮校准；卸载/重建时复位为 no-op）
  const tickRef = useRef<() => void>(() => undefined);
  // 新的总结请求 → 重置终态监测（同一请求只回调一次）
  useEffect(() => {
    settledRef.current = false;
  }, [summarizeFromId]);

  useEffect(() => {
    if (sessionId === null) return; // 草稿态无会话可轮询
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
        const res = await api.getChatSession(sessionId);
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
  }, [api, sessionId, pollIntervalMs]);

  // chat.event 实时帧（P1 第 8 帧）：按消息 id 去重合并（已存在=状态推进替换，不存在=追加排序），
  // 随后立即 REST 校准一轮（summary 终态判定依赖 session.summary，帧载荷不携带）
  const store = useWsStore();
  useEffect(() => {
    if (!store || sessionId === null) return;
    return store.onFrame((frame) => {
      if (typeof frame !== 'object' || frame === null) return;
      const f = frame as { type?: unknown; session_id?: unknown; message?: unknown };
      if (f.type !== 'chat.event' || f.session_id !== sessionId) return;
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
  }, [store, sessionId]);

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

  /* ---------- 总结展示（T-83）：状态提示气泡 + 创建信息 Markdown 卡 ---------- */

  // phase 提取为字符串/切片（滚动 effect 依赖字符串而非对象身份，防父层重渲染抖动）
  const summaryPhase = summaryView?.phase ?? null;
  const summaryDone = summaryView?.phase === 'done' ? summaryView.summary : null;
  const summaryErrorText = summaryView?.phase === 'error' ? summaryView.error : null;
  // 一键复制源文本 = 标题 + 空行 + 描述（markdown 源码原样，与表单回填内容一致）
  const summaryCopyText = summaryDone ? `${summaryDone.title}\n\n${summaryDone.description}` : '';
  const { state: copyState, run: runCopy } = useCopyFeedback();

  // 新消息/思考态 → 滚到底部（chat-messages 容器内滚动）；依赖末条 id 而非长度：
  // 轮询整组替换时长度可能不变（pending→replied 同帧），长度依赖会漏滚
  // task_progress（T-γ 任务进度卡片）随时间线交织展示：纳入可见集合（新进度也触发滚底）
  // 总结展示状态切换（T-83：running→done 卡片出现在流尾）同样触发滚底（phase 字符串依赖）
  const visible = messages.filter((m) => m.kind === 'message' || m.kind === 'task_progress');
  const pending = visible.some((m) => m.status === 'pending');
  const lastVisibleId = visible.length > 0 ? visible[visible.length - 1].id : null;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastVisibleId, pending, summaryPhase]);

  // 灯箱序列 = 全部可见消息中已加载 URL 的附件（按消息序；跨消息翻页）
  const lightboxImages: LightboxImage[] = [];
  for (const m of visible) {
    for (const a of m.attachments ?? []) {
      const url = attUrls[a.id];
      if (url) lightboxImages.push({ id: a.id, url, alt: a.filename });
    }
  }

  const send = async (content: string, imageIds?: number[]): Promise<void> => {
    if (sending || pending) return;
    // 只读守卫：T-β 三态——converted（随任务终态归档）/closed（人工弃置）均不可再发；
    // 复活草稿态例外（T-80）：首条消息经父层复活端点放行（converted → active 原子完成）
    if (!draft && !reviveMode && (sess !== null && sess.status !== 'active')) return;
    // 草稿/复活态：首条消息经父层原子建会话/复活（成功后父层绑定会话，key/轮询平滑接管）
    if (draft || reviveMode) {
      if ((draft && draftNoProject) || !onFirstSendRef.current) return;
      setSending(true);
      setSendError(null);
      try {
        await onFirstSendRef.current(content, imageIds);
        // 成功路径由父层绑定/复活会话承接，无需本地善后
      } catch (err) {
        setSendError(err instanceof ApiError ? err.code : 'send_failed');
        // 输入回填（消息未落库无处可显，回填才可重试/修改；待发送图片队列本就未清空）
        setInput(content);
      } finally {
        setSending(false);
      }
      return;
    }
    if (sessionId === null) return;
    setSending(true);
    setSendError(null);
    try {
      const msg = await api.postChatMessage(sessionId, content, imageIds);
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

  /** 注入/忽略确认（T-δ 判定卡片按钮）：confirm 态用户消息 → POST inject → 本地先行替换
   *  （chat.event 实时帧与轮询同帧冗余合并）；错误入卡内错误行（频控/能力/终态守卫人话文案） */
  const confirmInject = async (m: ChatMessage, action: 'inject' | 'ignore'): Promise<void> => {
    if (sessionId === null || m.inject_state !== 'confirm' || injectBusyId !== null) return;
    setInjectBusyId(m.id);
    setInjectError(null);
    try {
      const updated = await api.confirmChatInject(sessionId, m.id, action);
      setMessages((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
    } catch (err) {
      setInjectError({ messageId: m.id, code: err instanceof ApiError ? err.code : 'inject_failed' });
    } finally {
      setInjectBusyId(null);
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
    // 只读守卫同 send：converted/closed 均不可粘贴图片（复活态放行——随首条消息下发；
    // 草稿态仍走选项目提示分支）
    if ((!draft && !reviveMode && sess !== null && sess.status !== 'active') || draftNoProject) return;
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

  // 只读 = 非 active 会话（T-β 三态：converted=随任务终态归档 / closed=人工弃置，均只读）；
  // 复活草稿态例外（T-80：首条消息复活会话，历史已展示、输入可发）；
  // 草稿态 sess=null 不禁用输入（会话未建，首条消息建会话）
  const closed = !reviveMode && sess !== null && sess.status !== 'active';
  const readonlyText = sess?.status === 'converted' ? '会话已随任务终态归档（只读）' : '会话已结束（只读）';
  const canSubmit =
    !closed && !sending && !pending && !uploading && !draftNoProject && (input.trim() !== '' || pendingImages.length > 0);

  return (
    <div className="chat-panel" data-testid="chat-panel" aria-label="Agent 沟通">
      <div className="chat-header">
        <div className="chat-header-text">
          <div className="chat-header-title-row">
            <h3>
              <Icon name="messages-square" />
              Agent 沟通
            </h3>
            {/* 接续聊天继承/降级徽章（T-80）：绿=将复用源会话（历史随任务继承）；灰蓝=降级新建 */}
            {headerBadge ? (
              <span className={`chat-reuse-badge tone-${headerBadge.tone}`} data-testid="chat-header-badge" title={headerBadge.title}>
                {headerBadge.text}
              </span>
            ) : null}
            {/* 草稿态「改用已有会话」入口（T-81）：仅草稿态渲染；绑定后消失（不可更换） */}
            {draft && draftPickAction ? (
              <button
                type="button"
                className="chat-pick-existing"
                data-testid="chat-pick-existing"
                disabled={draftPickAction.disabled === true}
                title={draftPickAction.disabled === true ? (draftPickAction.disabledTitle ?? '请先选择项目') : '从本项目进行中的沟通会话中选择一个绑定本任务（替代新建会话）'}
                onClick={draftPickAction.onClick}
              >
                <Icon name="search" size={12} />
                {draftPickAction.label}
              </button>
            ) : null}
          </div>
          <p className="field-hint">
            {draft
              ? '与 Agent 对话澄清需求、确认方案（可发送图片辅助说明）；发出第一条消息即创建沟通会话并绑定当前所选项目'
              : '与 Agent 对话澄清需求、确认方案（可发送图片辅助说明）；沟通后可用描述框上方「从对话生成」回填标题与描述，对话记录与图片将作为任务起始上下文'}
            {/* 绑定态（T-β）：会话随任务存续为伴随频道，转任务后仍可继续沟通补充需求 */}
            {!draft && sess?.task ? '；会话为任务伴随频道，任务存续期间可继续沟通' : ''}
          </p>
        </div>
        {onClose ? (
          <button type="button" className="modal-close" data-testid="chat-close" aria-label="收起沟通面板" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        ) : null}
      </div>

      {/* 草稿态轻提示（T-α）：同项目已有进行中会话 → 指引去会话中心续聊，不阻断在此新开 */}
      {draft && hasExistingActive ? (
        <p className="hint chat-existing-hint" data-testid="chat-existing-hint">
          该项目有进行中沟通，
          <a href="#/chats">去会话中心继续 ›</a>
        </p>
      ) : null}

      <div className="chat-messages" data-testid="chat-messages" ref={scrollRef}>
        {visible.length === 0 ? (
          <p className="hint chat-empty">
            说说你的大致想法，例如「我想给报表页加导出功能，不确定 CSV 还是 Excel 合适」，Agent 会帮你澄清需求、确认方案；也可点「图片」或 Ctrl+V 粘贴截图辅助说明
          </p>
        ) : (
          visible.map((m) =>
            m.kind === 'task_progress' ? (
              /* 任务进度卡片（T-γ）：区别于对话气泡的窄条系统卡——里程碑徽章 + 一句话进展
                 + 伴随任务链接（可辨识来源任务与里程碑）；data-milestone 供测试定位 */
              <div key={m.id} className="chat-progress-card" data-testid={`chat-progress-${m.id}`} data-milestone={m.milestone ?? ''}>
                <span className="chat-progress-badge">
                  <Icon name={PROGRESS_ICONS[m.milestone ?? ''] ?? 'sparkles'} size={12} />
                  {CHAT_MILESTONE_LABELS[m.milestone ?? ''] ?? '进度'}
                </span>
                <span className="chat-progress-text">{m.content}</span>
                {sess?.task ? (
                  <a
                    className="chat-progress-task"
                    href={`#/task/${sess.task.public_id}`}
                    title={`查看伴随任务 ${sess.task.public_id}`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {sess.task.public_id}
                  </a>
                ) : null}
              </div>
            ) : (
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
              {m.role === 'user' && m.inject_state === 'confirm' && m.verdict ? (
                /* 判定卡片（T-δ）：执行期消息先经只读判定回合——意图分类 + 依据 + 建议供人工
                   裁定；点「注入任务」→ 指令于回合边界写入任务正在执行的同一 CLI 会话（不打断
                   在跑回合）；点「忽略」→ 消息仅留会话。不自动分流（unclear 兜底仍交人工） */
                <div className="chat-inject-card" data-testid={`chat-inject-card-${m.id}`}>
                  <div className="chat-inject-verdict">
                    <span className={`chat-inject-kind kind-${m.verdict.verdict}`}>
                      <Icon name={VERDICT_ICONS[m.verdict.verdict] ?? 'sparkles'} size={12} />
                      {CHAT_INJECT_VERDICT_LABELS[m.verdict.verdict] ?? m.verdict.verdict}
                    </span>
                    <span className="chat-inject-reason">{m.verdict.reason}</span>
                  </div>
                  {m.verdict.suggestion ? <p className="chat-inject-suggestion">{m.verdict.suggestion}</p> : null}
                  <div className="chat-inject-actions">
                    <button
                      type="button"
                      data-testid={`chat-inject-confirm-${m.id}`}
                      disabled={injectBusyId !== null}
                      onClick={() => void confirmInject(m, 'inject')}
                    >
                      <Icon name="send" size={14} />
                      注入任务
                    </button>
                    <button
                      type="button"
                      className="chat-inject-ignore-btn"
                      data-testid={`chat-inject-ignore-${m.id}`}
                      disabled={injectBusyId !== null}
                      onClick={() => void confirmInject(m, 'ignore')}
                    >
                      忽略（仅留会话）
                    </button>
                  </div>
                  {injectError && injectError.messageId === m.id ? (
                    <p className="chat-inject-error" role="alert" data-testid={`chat-inject-error-${m.id}`}>
                      {chatErrorText(injectError.code)}
                    </p>
                  ) : null}
                </div>
              ) : m.role === 'user' && m.inject_state ? (
                /* 注入状态徽章（T-δ 生命周期）：judging=判定回合进行中；queued=已确认排队
                   （回合边界生效）；injected=已注入任务线程；dropped=已作废（任务终态）；
                   ignored=已忽略（消息仅留会话） */
                <div className="chat-inject-status" data-testid={`chat-inject-status-${m.id}`}>
                  <span className={`chat-inject-badge st-${m.inject_state}`}>
                    <Icon name={INJECT_ICONS[m.inject_state] ?? 'sparkles'} size={12} />
                    {CHAT_INJECT_STATE_LABELS[m.inject_state] ?? m.inject_state}
                  </span>
                  <span className="chat-inject-note">
                    {m.inject_state === 'judging'
                      ? 'Agent 正在判定这条消息与执行中任务的关系…'
                      : m.inject_state === 'queued'
                        ? '指令将在当前回合结束后注入任务执行线程'
                        : m.inject_state === 'injected'
                          ? '指令已注入任务执行线程（同一 CLI 会话续行）'
                          : m.inject_state === 'dropped'
                            ? '任务已到终态，注入作废（消息保留在会话）'
                            : '已忽略：消息仅保留在会话，不进任务'}
                  </span>
                </div>
              ) : null}
            </div>
            )
          )
        )}
        {summaryView?.phase === 'running' ? (
          /* 总结进行中（T-83）：聊天流尾部 loading 提示气泡（纯 CSS 呼吸动画，复用 chat-pulse） */
          <div className="chat-summary-hint is-running" data-testid="chat-summary-running" role="status">
            <Icon name="sparkles" size={13} />
            正在总结对话，生成任务创建信息…
          </div>
        ) : null}
        {summaryDone !== null ? (
          /* 总结成功（T-83）：成功提示气泡 + 创建信息卡（标题/描述 Markdown 渲染 + 一键复制
             + 重新生成入口；复用 clipboard.ts 复制状态机，带成功反馈） */
          <>
            <div className="chat-summary-hint is-done" data-testid="chat-summary-done" role="status">
              <Icon name="circle-check" size={13} />
              已回填标题与描述
            </div>
            <div className="chat-summary-card" data-testid="chat-summary-card">
              <div className="chat-summary-head">
                <span className="chat-summary-label">任务创建信息</span>
                <button
                  type="button"
                  className="chat-summary-copy"
                  data-testid="chat-summary-copy"
                  onClick={() => void runCopy(summaryCopyText)}
                >
                  <Icon name="copy" size={12} />
                  {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
                </button>
              </div>
              <p className="chat-summary-title" data-testid="chat-summary-title">
                {summaryDone.title}
              </p>
              <Markdown content={summaryDone.description} className="chat-summary-desc" testId="chat-summary-desc" />
              {onRegenerateSummary ? (
                <button type="button" className="chat-summary-regen" data-testid="chat-summary-regen" onClick={onRegenerateSummary}>
                  <Icon name="rotate-ccw" size={12} />
                  重新生成
                </button>
              ) : null}
            </div>
          </>
        ) : null}
        {summaryErrorText !== null ? (
          /* 总结失败（T-83）：错误提示 + 重试入口（重新生成；桌面表单行按钮同时保留） */
          <div className="chat-summary-hint is-error" data-testid="chat-summary-error" role="alert">
            <Icon name="circle-x" size={13} />
            {summaryErrorText}
            {onRegenerateSummary ? (
              <button type="button" className="chat-summary-retry" data-testid="chat-summary-retry" onClick={onRegenerateSummary}>
                <Icon name="rotate-ccw" size={12} />
                重新生成
              </button>
            ) : null}
          </div>
        ) : null}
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
            disabled={closed || draftNoProject || uploading || pendingImages.length >= CHAT_IMAGE_MAX_PER_MSG}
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
            placeholder={
              closed
                ? readonlyText
                : draftNoProject
                  ? '请先在左侧选择项目（沟通在项目仓库内进行）…'
                  : pending
                    ? '等待 Agent 回复…'
                    : '输入你的问题或补充（Enter 发送，Shift+Enter 换行）'
            }
            disabled={closed || sending || draftNoProject}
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