import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import { CHAT_IMAGE_MAX_PER_MSG, CHAT_TEXT_MAX, parseSummaryJson } from '@taskrelay/shared';
import { Icon, type IconName } from './Icon';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { Markdown } from './Markdown';
import { QuestionRecap } from './QuestionRecap';
import { ToolActivityBar, type ToolActivityRow } from './ToolActivityBar';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { queryCacheGet, queryCacheSet } from '../cache/queryCache';
import { parseJsonSafe } from '../format';
import { CHAT_INJECT_STATE_LABELS, CHAT_INJECT_VERDICT_LABELS, CHAT_MILESTONE_LABELS, chatErrorText } from '../constants';
import { useWsStore } from '../ws/context';
import { detectChatSummarySettlement, type ChatSummarySettled } from './chatSummary';
import { useCopyFeedback } from '../clipboard';
import { useChatImages } from '../hooks/useChatImages';
import { useChatDraftPersistence } from '../hooks/useChatDraft';
import { usePendingImagesLightbox } from '../hooks/usePendingImagesLightbox';
import { clearChatDraft, loadChatDraft } from '../chat-draft';
import type { ChatMessage, ChatSession, ChatSessionResponse } from '../api/types';
import { fetchUploadCached, getCachedUploadUrl, rememberUploadUrl } from '../api/uploadCache';

export type { ChatSummarySettled } from './chatSummary';

/**
 * 总结状态提示三态（T-104）：running=生成中（「正在总结对话，生成任务创建信息…」）/
 * done=已生成（「任务创建信息已生成」）/ error=失败（错误文案 + 重试入口）。单条互斥、
 * 水平居中（不再形似用户消息气泡）；落位 = 最新总结请求行在时间线中的位置（正常序其下
 * 紧邻最新摘要行 → 提示恰落最新创建信息卡上方，与定稿线框一致）。
 */
type ChatSummaryHintPhase = { phase: 'running' } | { phase: 'done' } | { phase: 'error'; error: string } | null;

/**
 * Agent 沟通面板（需求沟通聊天）：新建任务对话框侧栏 / 会话中心右列。
 * 草稿态（T-α）：session=null = 面板已开、会话未建——只开合不建库，首条消息经
 *  onFirstSend 由父层调原子建会话接口（建会话+落首条+派发一步完成，零孤儿）；
 *  成功后父层绑定会话并以 key 重挂载本组件为绑定态（消息经首轮轮询上屏）。
 * 实时性（P1）：`chat.event` 帧（USER_PUSH 第 8 帧）→ 按消息 id 去重合并，亚秒级到达；
 * REST 全量轮询仅在 WS 断线期间作兜底校准（T-121 轮询治理：WS open 时零轮询，会话消息
 * 量小、帧驱动 + 帧后单轮 REST 校准已覆盖实时性——持续性轮询曾参与打穿全局 API 限速配额）。
 * 总结元回合终态监测：summarizeFromId（请求行 id）之后的 summary 行 = 成功（携 session.summary）；
 * 请求行 failed = 失败（error 码转中文指引）；经 onSummarySettled 回调对话框层回填表单。
 * 创建信息卡时间线落位（T-104）：每条摘要记录行（kind=summary）按其序渲染一张只读卡落入
 * 消息流生成位置（多卡共存不覆盖，旧卡有迹可循）；状态提示单条互斥居中、锚定最新请求行；
 * 仅最新卡随 onRegenerateSummary 下发「重新生成」（会话中心不传 = 全只读）。
 * chat.event 不携带 session.summary → 帧到达后立即 REST 校准一轮（合并先行动，校准兜终态）。
 * 图片收发：选图/粘贴截图 → POST /api/uploads 预上传 → 随消息 image_ids 发送（≤3 张/条）；
 * 上传管线抽 useChatImages 共用 hook（与会话中心「新建会话」表单同源，防两处漂移）；
 * 气泡缩略图经 GET /api/uploads/:id 取 blob 显示、点击入灯箱（复用 .lightbox 样式族）；
 * 建任务转存后 uploads 行删除 → 拉取 404 回落文件名占位。
 */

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
   *  key 重挂载为绑定态；抛 ApiError → 面板显示错误码文案（输入回填可重试，不丢内容）。
   *  返回值（T-133）：复活分支父层回传落库首条消息行 → 面板本地追加使气泡即显（同 id 与
   *  chat.event 帧/轮询幂等）；草稿态父层重挂载接管、返回 undefined 无需本地追加 */
  onFirstSend?: (content: string, imageIds?: number[]) => Promise<ChatMessage | undefined>;
  /** 草稿态项目未选 → 输入禁用（提示先选项目；发出首条消息前项目可切换） */
  draftProjectId?: number | null;
  /** 草稿态轻提示：同项目已有进行中会话 → 顶部一行「去会话中心继续」链接（不阻断新建） */
  hasExistingActive?: boolean;
  /** 复活草稿态（T-80 接续复活）：会话非空（converted 归档）但首条消息改走 onFirstSend
   *  （父层调复活端点：converted→active+落首条原子完成）——历史消息照常轮询展示、输入可发；
   *  成功后父层以复活后的 active 会话更新 session，本组件同 id 平滑转为绑定态。
   *  T-94：复活态判定纳入会话状态——会话一旦 active（父层回写/轮询校准）自动退出复活态，
   *  后续消息走普通消息端点（不再误走复活端点 → Hub 409 session_not_active） */
  reviveOnFirstSend?: boolean;
  /** 头部徽章（T-80 接续聊天继承/降级提示）：tone=reuse 绿「将复用源会话」/ new 灰蓝「新建会话」；
   *  title 悬停展开完整原因。缺省不渲染（会话中心等场景无此语义） */
  headerBadge?: { tone: 'reuse' | 'new'; text: string; title?: string };
  /** 草稿态头部动作（T-81「改用已有会话」入口）：仅草稿态（session=null）渲染于面板头部；
   *  绑定后父层不再传——与「已发起沟通即锁定」语义一致（绑定会话不可更换）。
   *  disabled=true（项目未选）时置灰 + disabledTitle 悬停指引 */
  draftPickAction?: { label: string; onClick: () => void; disabled?: boolean; disabledTitle?: string };
  /** 重新生成总结（最新创建信息卡「↻ 重新生成」/ 失败提示重试入口；父层 handleSummarize）。
   *  不传 = 只读形态（会话中心：旧卡新卡均只读+复制，无重新生成入口） */
  onRegenerateSummary?: () => void;
}

const DEFAULT_POLL_MS = 2000;
/** 回合内工具活动行保留上限（T-102）：帧「最新态」节流入条目足够辨识活性，防超长回合无界增长 */
const CHAT_ACTIVITY_ROWS_MAX = 50;
/** 回合内工具活动状态（T-102）：turnId = 活动所属回合（chat_assign.message_id，即 pending 用户消息
 *  行 id）；rows = 已收活动帧（节流后每帧一条）。null turnId = 本回合尚无活动帧（零渲染）。 */
interface ChatActivityState {
  turnId: number | null;
  rows: ToolActivityRow[];
}

/** 任务进度里程碑图标（T-γ）：milestone → Icon 名（icons.gen 清单内）；无/未知 → sparkles */
const PROGRESS_ICONS: Record<string, IconName> = {
  started: 'clock',
  complete: 'check-check',
  failed: 'circle-x',
  cancelled: 'ban',
};

/**
 * 进度行归属任务编号（T-127）：优先取落库列 task_public_id（hub 固定事件 + agent 上报两通道
 * 写入，REST 与 WS chat.event 同值）；历史旧行无该列 → 回退解析 content——先「任务 T-x」前缀
 * （开始/取消模板与带标记前缀的等待确认提醒均命中），complete/failed 收尾模板行再回退 content
 * 首个 T- 编号（收尾摘要惯例首提归属任务）；皆不命中 → null（不渲染链接，宁可缺省也不误挂
 * 会话当前绑定任务——历史线程编号被统一为当前编号即本修复根因）。
 */
export function progressTaskPublicId(m: ChatMessage): string | null {
  if (m.task_public_id) return m.task_public_id;
  const prefixed = m.content.match(/任务\s*(T-\d+)/);
  if (prefixed) return prefixed[1];
  if (m.milestone === 'complete' || m.milestone === 'failed') {
    const anyId = m.content.match(/T-\d+/);
    if (anyId) return anyId[0];
  }
  return null;
}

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

/** 提问选项解析（T-116）：options_json → 字符串数组（损坏/非数组 → 空 = 「（等待输入答复）」形态） */
function chatQuestionOptions(m: ChatMessage): string[] {
  const parsed = parseJsonSafe<unknown[]>(m.options_json, null);
  return Array.isArray(parsed) ? parsed.filter((o): o is string => typeof o === 'string' && o.length > 0) : [];
}

/** 已答复态派生（T-116）：question 之后存在用户消息 → 已答复，answer = 其后首条用户消息内容
 *  （截断展示）。Hub 不另立已答复状态列——消息流即事实源（REST 全量与 chat.event 合并两路
 *  到达后派生结果一致；与任务侧 meta.answered 落库标记语义等价）。
 *  T-129：增补 fullAnswer（未截断全文）——只读回顾匹配选项与截断展示都用全文，
 *  answer 仅承载标记行截断展示 */
export function chatQuestionAnswered(
  messages: ChatMessage[],
  q: ChatMessage,
): { answered: boolean; answer?: string; fullAnswer?: string } {
  const next = messages.find((m) => m.id > q.id && m.role === 'user');
  if (!next) return { answered: false };
  const full = next.content.trim();
  const answer = full.length > 60 ? `${full.slice(0, 60)}…` : full;
  return { answered: true, answer, fullAnswer: full };
}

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
  onRegenerateSummary,
}: AgentChatPanelProps): ReactElement {
  const api = client ?? getDefaultClient();
  // T-117 查询缓存：消息流按会话 id 为键种子化——切换会话面板以 key=session.id 重挂载，
  // 初始化器命中缓存 → 旧消息立即上屏（无白屏），轮询 tick 静默重取就地更新
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    const id = session?.id ?? null;
    if (id === null) return [];
    return queryCacheGet<ChatSessionResponse>(cacheKeys.chatSession(id))?.messages ?? [];
  });
  // 会话状态以轮询回写为准（他端建任务关会话等场景面板即时反映只读态；创建时快照仅初值）
  const [sess, setSess] = useState<ChatSession | null>(session);
  // T-124 草稿恢复：仅可输入态（进行中 active / 复活 reviveOnFirstSend）回填半写文本；
  // 草稿态（session=null 无 id）与已结束态（converted/closed 非复活）返回空。
  // 面板随 key=会话 id 重挂载切换会话 → 初始化器逐会话执行，不串草稿
  const [input, setInput] = useState<string>(() => {
    if (session === null) return '';
    if (!reviveOnFirstSend && session.status !== 'active') return '';
    return loadChatDraft(session.id)?.text ?? '';
  });
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  // T-δ 注入确认：单卡在途防抖（禁双击/并发确认）+ 卡内错误行（保留在其他卡片外）
  const [injectBusyId, setInjectBusyId] = useState<number | null>(null);
  const [injectError, setInjectError] = useState<{ messageId: number; code: string } | null>(null);
  // T-137 中断与编辑重发：中断按钮能力（详情响应 cancel_supported；旧 hub 缺省 false 隐藏）+
  // 在途防抖；编辑态单卡（editingId）+ 文本草稿；中断回复折叠展开集（cancelled agent 行）
  const [cancelSupported, setCancelSupported] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editText, setEditText] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [expandedCancelled, setExpandedCancelled] = useState<ReadonlySet<number>>(new Set());
  // T-102 回合内工具活动（「思考中」气泡下活动条）：chat_tool_activity 帧经 chat.event 合成行
  // 下发（kind=tool_activity、id=-(回合 message_id)、不落库）——帧处理层拦截，不入消息流
  const [activity, setActivity] = useState<ChatActivityState>({ turnId: null, rows: [] });
  const scrollRef = useRef<HTMLDivElement>(null);
  const draft = session === null;
  const draftNoProject = draft && draftProjectId === null;
  // 复活草稿态（T-80）：会话非空（converted 归档）但首条消息改走 onFirstSend（父层复活端点）——
  // 只读守卫按可发处理（历史照常展示，输入/选图可用）；成功后父层更新 session 为 active 平滑转绑定态。
  // T-94：判定纳入会话状态（sess 优先——父层回写与轮询校准双源镜像）——复活成功后自动退出复活态，
  // 后续消息改走普通消息端点；否则续发仍走复活端点 → Hub 只放行 converted → 409 session_not_active
  const effectiveStatus = sess?.status ?? session?.status ?? null;
  const reviveMode = reviveOnFirstSend && session !== null && effectiveStatus !== 'active';
  const sessionId = session?.id ?? null;
  // T-124 草稿持久化资格：绑定态且可输入（进行中 active / 复活态）才存取；
  // 已结束会话（converted/closed 非复活）与草稿态（session=null）不存不恢复
  const draftEligible = sessionId !== null && (reviveMode || effectiveStatus === 'active');
  // 图片收发：待发送队列/上传/粘贴管线在共用 hook（useChatImages，与「新建会话」表单同源）；
  // 气泡缩略图 URL / 灯箱为本组件局部态。粘贴守卫：只读会话（converted/closed）不可收图；
  // 复活态放行——随首条消息下发；草稿态未选项目也拦（选图按钮同守卫，提示先选项目）
  const images = useChatImages({
    client: api,
    onError: setSendError,
    blocked: () => (!draft && !reviveMode && sess !== null && sess.status !== 'active') || draftNoProject,
  });
  // 待发送缩略图点击放大（T-87）：灯箱状态/序列/移除联动收敛在共用 hook（两处图格同源防漂移）
  const pendingLightbox = usePendingImagesLightbox(images);
  // T-124 草稿持久化：文本 + 待发送图种子节流存 localStorage、挂载恢复图种子、卸载 flush
  useChatDraftPersistence({
    sessionId,
    enabled: draftEligible,
    text: input,
    images: images.pendingImages.map((im) => ({ id: im.id, filename: im.filename })),
    onRestoreImages: images.restore,
  });
  const [attUrls, setAttUrls] = useState<Record<number, string | null>>({});
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 每个附件 id 只拉取一次（含发送时本地预览种子——同内容免再 fetch）
  const attFetchRef = useRef<Set<number>>(new Set());
  // T-128：缩略图 objectURL 升级为模块级缓存页面级持有（uploadCache.ts），不随面板卸载
  // revoke——重挂载/切会话直接复用缓存，失效 id 靠负缓存全生命周期只 404 一次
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

  const store = useWsStore();
  // T-121 轮询治理：2s 全量轮询降级为断线兜底——WS open 期间零轮询（实时性由 chat.event
  // 帧驱动 + 帧后单轮 REST 校准覆盖）；断线（closed/connecting/idle）恢复轮询校准，重连
  // open 后自动停（effect 因 wsOpen 翻转重建，首轮 tick 即重连校准）。store 为 null（测试
  // 未包 Provider / 未认证挂载窗口）时恒按断线兜底，与旧全时轮询行为兼容。
  const [wsOpen, setWsOpen] = useState(() => store?.getStatus() === 'open');
  useEffect(() => {
    if (!store) return;
    setWsOpen(store.getStatus() === 'open');
    return store.onStatusChange((s) => setWsOpen(s === 'open'));
  }, [store]);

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
        // T-117：成功响应写查询缓存（切换会话/重进面板的种子化数据源；chat.event 帧
        // 本地合并后的 REST 校准也经此收敛，缓存始终贴近服务端最新态）
        queryCacheSet(cacheKeys.chatSession(sessionId), res);
        setMessages(res.messages);
        setSess(res.session);
        setPollError(null);
        // T-137 中断按钮能力随详情回写（旧 hub 无字段 → 缺省 false 隐藏中断入口）
        setCancelSupported(res.cancel_supported === true);
        detectSummary(res);
      } catch (err) {
        if (alive) setPollError(err instanceof ApiError ? err.code : 'poll_failed');
      }
    };
    tickRef.current = () => {
      void tick();
    };
    void tick();
    const timer = wsOpen ? null : setInterval(() => {
      void tick();
    }, pollIntervalMs);
    return () => {
      alive = false;
      if (timer !== null) clearInterval(timer);
      tickRef.current = () => undefined;
    };
  }, [api, sessionId, pollIntervalMs, wsOpen]);

  // chat.event 实时帧（P1 第 8 帧）：按消息 id 去重合并（已存在=状态推进替换，不存在=追加排序），
  // 随后立即 REST 校准一轮（summary 终态判定依赖 session.summary，帧载荷不携带）。
  // T-102：kind=tool_activity 合成行（id=负数回合 id、不落库）在此拦截——不进消息流、不触发校准，
  // 追加为「思考中」活动条行（回合切换自动重置）；回合结束行随 pending 消失由下方 effect 清除
  useEffect(() => {
    if (!store || sessionId === null) return;
    return store.onFrame((frame) => {
      if (typeof frame !== 'object' || frame === null) return;
      const f = frame as { type?: unknown; session_id?: unknown; message?: unknown };
      if (f.type !== 'chat.event' || f.session_id !== sessionId) return;
      const msg = f.message as ChatMessage | undefined;
      if (!msg || typeof msg.id !== 'number') return;
      if (msg.kind === 'tool_activity') {
        const turnId = -msg.id; // 合成 id = -(回合 message_id)
        const row: ToolActivityRow = { seq: 0, tool: msg.tool ?? '', target: msg.content || null };
        setActivity((prev) => {
          const base = prev.turnId === turnId ? prev.rows : [];
          const rows = [...base, { ...row, seq: base.length }].slice(-CHAT_ACTIVITY_ROWS_MAX);
          return { turnId, rows };
        });
        return;
      }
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

  // 气泡缩略图 URL：消息附件 → 模块级缓存（T-128）→ fetchUpload blob → objectURL。
  // 缓存命中（objectURL 复用 / 负缓存占位）直接置值零请求；未命中经 fetchUploadCached
  // 拉取（内部记负缓存/blob 缓存 + in-flight 去重）。null=失效占位（建任务转存后 404）
  useEffect(() => {
    for (const m of messages) {
      for (const a of m.attachments ?? []) {
        if (attFetchRef.current.has(a.id)) continue;
        attFetchRef.current.add(a.id);
        const cached = getCachedUploadUrl(a.id);
        if (cached !== undefined) {
          setAttUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: cached }));
          continue;
        }
        void fetchUploadCached(a.id, () => api.fetchUpload(a.id))
          .then((url) => setAttUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: url })))
          .catch(() => setAttUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: null })));
      }
    }
  }, [messages, api]);

  /* ---------- 总结展示（T-83/T-104）：创建信息卡按时间线落位 + 单条居中状态提示 ---------- */

  // 摘要记录行（每次成功生成一条，T-104 多卡按时间序共存）与总结请求行（状态提示锚点）
  const summaryRows = messages.filter((m) => m.kind === 'summary');
  const reqRows = messages.filter((m) => m.kind === 'summarize_request');
  const latestSummaryRow = summaryRows.length > 0 ? summaryRows[summaryRows.length - 1] : null;
  // 最新摘要行可解析性（脏行防御：不可解析零渲染——hub 仅解析成功才落摘要行，理论不发生）
  const latestSummaryOk = latestSummaryRow !== null && parseSummaryJson(latestSummaryRow.content) !== null;
  const latestReqRow = reqRows.length > 0 ? reqRows[reqRows.length - 1] : null;
  // 当前总结流（对话框场景 summarizeFromId 下发）：请求行 + 终态判定（摘要行 id 晚于请求行 = 成功）
  const flowReq = summarizeFromId != null ? (reqRows.find((m) => m.id === summarizeFromId) ?? null) : null;
  const flowSettled = summarizeFromId != null && summaryRows.some((s) => s.id > summarizeFromId);
  // 状态提示三态互斥（T-104）：生成中（当前流未终态，覆盖轮询未跟上的请求行缺位间隙）>
  // 失败（最新请求行 failed）> 已生成（有摘要记录且晚于最新请求行；含会话中心旧会话无活跃流）
  const summaryHint: ChatSummaryHintPhase = (() => {
    if (summarizeFromId != null && !flowSettled && flowReq?.status !== 'failed') return { phase: 'running' };
    if (latestReqRow?.status === 'failed') return { phase: 'error', error: chatErrorText(latestReqRow.error ?? 'failed') };
    if (latestSummaryOk && (latestReqRow === null || latestSummaryRow.id > latestReqRow.id)) return { phase: 'done' };
    return null;
  })();
  // 提示落位锚点：生成中 = 当前流请求行（轮询未跟上时 null → 流尾）；已生成/失败 = 最新请求行
  // （正常序其下紧邻对应摘要行 → 提示恰落最新创建信息卡上方，与定稿线框一致）
  const hintAnchorId = summaryHint?.phase === 'running' ? (flowReq?.id ?? null) : (latestReqRow?.id ?? null);
  const hintNode: ReactElement | null =
    summaryHint === null
      ? null
      : summaryHint.phase === 'running' ? (
          <div key="chat-summary-hint" className="chat-summary-hint is-running" data-testid="chat-summary-running" role="status">
            <Icon name="sparkles" size={13} />
            正在总结对话，生成任务创建信息…
          </div>
        ) : summaryHint.phase === 'done' ? (
          <div key="chat-summary-hint" className="chat-summary-hint is-done" data-testid="chat-summary-done" role="status">
            <Icon name="circle-check" size={13} />
            任务创建信息已生成
          </div>
        ) : (
          <div key="chat-summary-hint" className="chat-summary-hint is-error" data-testid="chat-summary-error" role="alert">
            <Icon name="circle-x" size={13} />
            {summaryHint.error}
            {onRegenerateSummary ? (
              <button type="button" className="chat-summary-retry" data-testid="chat-summary-retry" onClick={onRegenerateSummary}>
                <Icon name="rotate-ccw" size={12} />
                重新生成
              </button>
            ) : null}
          </div>
        );

  // 新消息/思考态 → 滚到底部（chat-messages 容器内滚动）；依赖末条 id 而非长度：
  // 轮询整组替换时长度可能不变（pending→replied 同帧），长度依赖会漏滚
  // task_progress（T-γ 任务进度卡片）随时间线交织展示：纳入可见集合（新进度也触发滚底）
  // 总结状态切换/新摘要卡落位（T-104：卡不在 visible 集合内）同样触发滚底（phase + 最新摘要 id）
  const visible = messages.filter((m) => m.kind === 'message' || m.kind === 'task_progress' || m.kind === 'question');
  const pending = visible.some((m) => m.status === 'pending');
  const lastVisibleId = visible.length > 0 ? visible[visible.length - 1].id : null;
  const hintPhaseKey = summaryHint?.phase ?? '';
  const latestSummaryId = latestSummaryRow?.id ?? null;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastVisibleId, pending, hintPhaseKey, latestSummaryId]);

  // 活动条生命周期（T-102）：所属回合不再 pending（回复/失败/会话切换）→ 清除（「回合结束消失」，
  // 不落库）。轮询整组替换与 chat.event 状态推进两路收敛于此（messages 是回合状态的唯一事实源）。
  // 新活动帧到达同样触发滚底（rows 长度进依赖）
  const activityRows = activity.turnId !== null ? activity.rows : [];
  const pendingMsgId = useMemo(() => visible.find((m) => m.status === 'pending')?.id ?? null, [visible]);
  useEffect(() => {
    if (activity.turnId === null) return;
    if (activity.turnId !== pendingMsgId) setActivity({ turnId: null, rows: [] });
  }, [activity.turnId, pendingMsgId]);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && activityRows.length > 0) el.scrollTop = el.scrollHeight;
  }, [activityRows.length]);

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
        const firstMessage = await onFirstSendRef.current(content, imageIds);
        // T-133 双保险（web 层）：复活成功父层回传落库首条消息行 → 本地追加（按 id 去重沿用
        // 普通发送路径）——WS open 轮询关闭时气泡即显、不等 Agent 首帧应答；与 hub chat.event
        // 帧/轮询校准对同 id 幂等（帧合并=已存在替换），不重复气泡
        if (firstMessage !== undefined) {
          setMessages((prev) => (prev.some((m) => m.id === firstMessage.id) ? prev : [...prev, firstMessage]));
        }
        // T-124 发送成功 → 清该会话草稿（复活态有 id 可清；草稿态 sessionId=null 无需清）
        if (sessionId !== null) clearChatDraft(sessionId);
        // 草稿态成功后父层以 key 重挂载本组件（本实例状态随卸载销毁），无需本地善后；
        // 复活态同实例平滑转绑定态（父层仅回写 session）→ 实发图按 id 清队（预览种子接管
        // 缩略图），否则队列残留导致下一条回复重复携带同批图
        if (reviveMode && imageIds && imageIds.length > 0) {
          const seeds = images.takeForSend(imageIds);
          for (const [idStr, url] of Object.entries(seeds)) {
            attFetchRef.current.add(Number(idStr));
            rememberUploadUrl(Number(idStr), url); // 种子 URL 移交页面级缓存（重挂载免再 fetch）
          }
          if (Object.keys(seeds).length > 0) setAttUrls((prev) => ({ ...prev, ...seeds }));
        }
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
      // T-124 发送成功 → 清该会话草稿（输入与队列已清，节流写入随即落空草稿 = 键移除）
      clearChatDraft(sessionId);
      // 发送成功 → 本地预览种子接管实发图缩略图（同内容免再 fetch）；按实发 id 精准清队
      // （发送在途期间新入队的图保留在队列，不吞不丢）
      if (imageIds && imageIds.length > 0) {
        const seeds = images.takeForSend(imageIds);
        for (const [idStr, url] of Object.entries(seeds)) {
          attFetchRef.current.add(Number(idStr));
          rememberUploadUrl(Number(idStr), url); // 种子 URL 移交页面级缓存（重挂载免再 fetch）
        }
        if (Object.keys(seeds).length > 0) setAttUrls((prev) => ({ ...prev, ...seeds }));
      }
    } catch (err) {
      setSendError(err instanceof ApiError ? err.code : 'send_failed');
    } finally {
      setSending(false);
    }
  };

  /** 中断当前回合（T-137）：pending 期间发送按钮切换为中断按钮 → POST cancel → 用户行本地
   *  替换为 cancelled（chat.event 实时帧同帧冗余合并）；输入框内容保留（用户可接着编辑重发）。
   *  旧 agent 无 chat_cancel cap → hub 409 cancel_unsupported（错误入 sendError 行） */
  const cancelTurn = async (): Promise<void> => {
    if (sessionId === null || !pending || cancelling) return;
    setCancelling(true);
    setSendError(null);
    try {
      const updated = await api.cancelChatTurn(sessionId);
      setMessages((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
    } catch (err) {
      setSendError(err instanceof ApiError ? err.code : 'cancel_failed');
    } finally {
      setCancelling(false);
    }
  };

  /** 编辑重发（T-137）：用户气泡原地进入编辑态 → 保存 = 原址覆盖（edited_at 标记）+ 新内容
   *  续起新回合（hub resume 会话上下文不丢）；本地先行替换行（status 重置 pending → 思考气泡
   *  即显）；空文本/内容未变 → 直接退出编辑态（无副作用） */
  const startEdit = (m: ChatMessage): void => {
    setEditingId(m.id);
    setEditText(m.content);
  };

  const submitEdit = async (m: ChatMessage): Promise<void> => {
    if (sessionId === null || editBusy) return;
    const content = editText.trim();
    if (content === '' || content === m.content) {
      setEditingId(null);
      return;
    }
    setEditBusy(true);
    setSendError(null);
    try {
      const updated = await api.editChatMessage(sessionId, m.id, content);
      setMessages((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setEditingId(null);
    } catch (err) {
      setSendError(err instanceof ApiError ? err.code : 'edit_failed');
    } finally {
      setEditBusy(false);
    }
  };

  /** 中断回复折叠展开切换（T-137：cancelled agent 行默认折叠，点击展开全文） */
  const toggleCancelled = (id: number): void => {
    setExpandedCancelled((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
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
    if ((!content && images.pendingImages.length === 0) || sending || pending || images.uploading) return;
    const ids = images.pendingIds();
    setInput('');
    void send(content, ids.length > 0 ? ids : undefined);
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
    !closed && !sending && !pending && !images.uploading && !draftNoProject && (input.trim() !== '' || images.pendingImages.length > 0);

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
        {visible.length === 0 && summaryRows.length === 0 && reqRows.length === 0 ? (
          <p className="hint chat-empty">
            说说你的大致想法，例如「我想给报表页加导出功能，不确定 CSV 还是 Excel 合适」，Agent 会帮你澄清需求、确认方案；也可点「图片」或 Ctrl+V 粘贴截图辅助说明
          </p>
        ) : (
          messages.map((m) => {
            // 合成活动行（T-102）不进时间线（帧处理层已拦截为活动条）
            if (m.kind === 'tool_activity') return null;
            // 总结请求行不直显：最新请求行位置落单条状态提示（T-104 时间线落位锚点）
            if (m.kind === 'summarize_request') return m.id === hintAnchorId ? hintNode : null;
            // 摘要记录行 = 任务创建信息卡（T-104：每条记录按序落位时间线，多卡共存不覆盖）
            if (m.kind === 'summary') {
              return <SummaryCard key={m.id} message={m} isLatest={m.id === latestSummaryRow?.id} onRegenerate={onRegenerateSummary} />;
            }
            // 待确认提问气泡（T-116，定稿「布局交互」）：虚线框卡片=question 形态——待答复：选项按钮
            // （点选=直接发送该选项，也可下方输入框自由作答）/无选项 →「（等待输入答复）」提示；
            // 已答复（其后存在用户消息派生）：✓ 标记行 + 只读回顾行（T-129 方案 A：选项只读可见，
            // 点选高亮 / 自由说明置灰+高亮条目）；会话终止态（converted/closed）或发送
            // 在途 → 按钮禁点置灰。与任务详情对话流 MessageBubble question 形态一致
            if (m.kind === 'question') {
              const options = chatQuestionOptions(m);
              const answered = chatQuestionAnswered(messages, m);
              return (
                <div key={m.id} className="chat-msg chat-msg-agent" data-testid={`chat-msg-question-${m.id}`}>
                  <div className="chat-bubble chat-question">
                    <div className="chat-question-text">{m.content}</div>
                    <div className="chat-question-options">
                      {answered.answered ? (
                        <>
                          {/* 已答复标记行保留（状态锚点）；有选项时追加只读回顾行（T-129 方案 A） */}
                          <span className="answered-mark" data-testid={`chat-question-answered-${m.id}`}>
                            ✓ 已答复{answered.answer ? `：${answered.answer}` : ''}
                          </span>
                          {options.length > 0 ? (
                            <QuestionRecap options={options} answer={answered.fullAnswer ?? ''} idPrefix={`chat-qrecap-${m.id}`} />
                          ) : null}
                        </>
                      ) : (
                        options.map((opt, i) => (
                          <button
                            key={`${m.id}-${i}`}
                            type="button"
                            className="chat-qopt"
                            data-testid={`chat-qopt-${m.id}-${i}`}
                            disabled={closed || sending || pending}
                            onClick={() => void send(opt)}
                          >
                            {opt}
                          </button>
                        ))
                      )}
                      {options.length === 0 && !answered.answered ? <span className="hint">（等待输入答复）</span> : null}
                    </div>
                  </div>
                </div>
              );
            }
            const progressTaskId = m.kind === 'task_progress' ? progressTaskPublicId(m) : null;
            return m.kind === 'task_progress' ? (
              /* 任务进度卡片（T-γ）：区别于对话气泡的窄条系统卡——里程碑徽章 + 一句话进展
                 + 归属任务链接（T-127：按行归属编号渲染，历史线程不再统一挂会话当前绑定任务）；
                 data-milestone 供测试定位 */
              <div key={m.id} className="chat-progress-card" data-testid={`chat-progress-${m.id}`} data-milestone={m.milestone ?? ''}>
                <span className="chat-progress-badge">
                  <Icon name={PROGRESS_ICONS[m.milestone ?? ''] ?? 'sparkles'} size={12} />
                  {CHAT_MILESTONE_LABELS[m.milestone ?? ''] ?? '进度'}
                </span>
                <span className="chat-progress-text">{m.content}</span>
                {progressTaskId ? (
                  <a
                    className="chat-progress-task"
                    data-testid={`chat-progress-task-${m.id}`}
                    href={`#/task/${progressTaskId}`}
                    title={`查看归属任务 ${progressTaskId}`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {progressTaskId}
                  </a>
                ) : null}
              </div>
            ) : (
            <div key={m.id} className={`chat-msg chat-msg-${m.role}`} data-testid={`chat-msg-${m.role}`}>
              {/* Agent 回复以共享 Markdown 组件渲染（P1；```svg 围栏 → 线框图）；用户消息保持纯文本 + 图片缩略图。
                  T-137 中断回复（status=cancelled）：保留原文 + 中断标记，默认折叠单行预览、点击展开 */}
              {m.role === 'agent' ? (
                m.status === 'cancelled' ? (
                  <div className="chat-bubble chat-bubble-cancelled" data-testid={`chat-cancelled-reply-${m.id}`}>
                    <div className="chat-cancelled-head">
                      <span className="chat-cancelled-mark">
                        <Icon name="ban" size={12} />
                        该回复已被中断
                      </span>
                      <button
                        type="button"
                        className="chat-cancelled-toggle"
                        data-testid={`chat-cancelled-toggle-${m.id}`}
                        onClick={() => toggleCancelled(m.id)}
                      >
                        {expandedCancelled.has(m.id) ? '收起' : '展开'}
                      </button>
                    </div>
                    {expandedCancelled.has(m.id) ? (
                      <Markdown content={m.content} />
                    ) : (
                      <p className="chat-cancelled-preview">
                        {m.content.replace(/\s+/g, ' ').trim().slice(0, 80)}
                        {m.content.trim().length > 80 ? '…' : ''}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="chat-bubble chat-bubble-md">
                    <Markdown content={m.content} />
                  </div>
                )
              ) : (
                <div className="chat-bubble">
                  {editingId === m.id ? (
                    <textarea
                      className="chat-edit-textarea"
                      data-testid={`chat-edit-textarea-${m.id}`}
                      aria-label="编辑消息"
                      value={editText}
                      rows={3}
                      maxLength={CHAT_TEXT_MAX}
                      onChange={(e) => setEditText(e.target.value)}
                    />
                  ) : (
                    <>
                      {m.content}
                      {/* T-137 已编辑标记（edited_at 非空：原址覆盖重发过） */}
                      {m.edited_at ? (
                        <span className="chat-edited-mark" data-testid={`chat-edited-mark-${m.id}`}>
                          已编辑
                        </span>
                      ) : null}
                    </>
                  )}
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
              {/* T-137 编辑重发入口（用户消息行、非在跑回合、会话可写）：单卡编辑态——气泡内
                  textarea 原地编辑 + 保存/取消操作行；保存 = 原址覆盖 + 新内容续起新回合 */}
              {m.role === 'user' && m.kind === 'message' && m.status !== 'pending' && !closed ? (
                editingId === m.id ? (
                  <div className="chat-edit-actions" data-testid={`chat-edit-actions-${m.id}`}>
                    <button
                      type="button"
                      data-testid={`chat-edit-save-${m.id}`}
                      disabled={editBusy || editText.trim() === '' || editText.trim() === m.content}
                      onClick={() => void submitEdit(m)}
                    >
                      {editBusy ? '保存中…' : '保存重发'}
                    </button>
                    <button
                      type="button"
                      className="chat-edit-cancel"
                      data-testid={`chat-edit-cancel-${m.id}`}
                      disabled={editBusy}
                      onClick={() => setEditingId(null)}
                    >
                      取消
                    </button>
                  </div>
                ) : editingId === null ? (
                  <button
                    type="button"
                    className="chat-edit-btn"
                    data-testid={`chat-edit-btn-${m.id}`}
                    onClick={() => startEdit(m)}
                  >
                    <Icon name="square-pen" size={12} />
                    编辑重发
                  </button>
                ) : null
              ) : null}
              {/* T-137 中断标记：用户行 status=cancelled（回合被人类中断——气泡保留原文 + 标记行） */}
              {m.role === 'user' && m.status === 'cancelled' ? (
                <div className="chat-msg-cancelled" data-testid={`chat-cancelled-mark-${m.id}`}>
                  <Icon name="ban" size={12} />
                  本回合已中断（可编辑重发）
                </div>
              ) : null}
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
            );
          })
        )}
        {/* 生成中提示缺省落位（当前流请求行尚未轮询到达）→ 流尾 */}
        {hintAnchorId === null ? hintNode : null}
        {pending ? (
          <div className="chat-msg chat-msg-agent" data-testid="chat-pending">
            <div className="chat-bubble chat-thinking">Agent 正在思考…</div>
            {/* T-102 回合内工具活动条：「思考中」下的活体信号（chat_tool_activity 帧节流入条，
                样式复用任务线程「执行中 · 工具活动」面板；回合内临时态、不落库、回合结束清除） */}
            <ToolActivityBar rows={activityRows} head="思考中 · 工具活动" testId="chat-tool-activity" rowTestIdPrefix="chat-tool-row" />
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
          {images.pendingImages.map((im, i) => (
            <span key={im.id} className="img-tile">
              {im.previewUrl ? (
                /* 点击放大预览（T-87）：缩略图即按钮面，灯箱复用 ImageLightbox（.lightbox 样式族） */
                <button
                  type="button"
                  className="img-tile-open"
                  aria-label={`预览 ${im.filename}`}
                  title="点击放大预览"
                  data-testid={`chat-pending-open-${i}`}
                  onClick={() => pendingLightbox.openAt(i)}
                >
                  <img src={im.previewUrl} alt={im.filename} />
                </button>
              ) : (
                <span className="img-fallback">{im.filename}</span>
              )}
              <button type="button" className="img-remove" aria-label={`移除 ${im.filename}`} data-testid={`chat-pending-remove-${i}`} onClick={() => pendingLightbox.removeAt(i)}>
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
          <button
            type="button"
            className="img-add-tile"
            data-testid="chat-image-pick"
            disabled={closed || draftNoProject || images.uploading || images.pendingImages.length >= CHAT_IMAGE_MAX_PER_MSG}
            aria-label="发送图片"
            title={`发送图片或 Ctrl+V 粘贴截图（每条 ≤${CHAT_IMAGE_MAX_PER_MSG} 张、单张 ≤5MB）`}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name={images.uploading ? 'clock' : 'image-plus'} size={20} />
            <span>{images.uploading ? '上传中…' : '图片'}</span>
            <span className="img-add-hint">点击或 Ctrl+V</span>
          </button>
          <input
            ref={fileInputRef}
            data-testid="chat-image-input"
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={images.onFilePicked}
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
            onPaste={images.onPaste}
          />
          {/* T-137 中断按钮：Agent 回复期间（pending）发送按钮切换为中断——点击终止当前回合；
              回合结束恢复发送。旧 agent 无 chat_cancel cap（cancel_supported=false）→ 保持原
              禁用发送按钮（降级隐藏中断入口，不产生半态） */}
          {pending && cancelSupported ? (
            <button
              type="button"
              className="chat-cancel-btn"
              data-testid="chat-cancel"
              disabled={cancelling}
              title="终止 Agent 当前回复（可编辑消息后重发）"
              onClick={() => void cancelTurn()}
            >
              <Icon name="square" />
              {cancelling ? '中断中…' : '中断'}
            </button>
          ) : (
            <button type="submit" data-testid="chat-send" disabled={!canSubmit}>
              <Icon name="send" />
              {sending ? '发送中…' : '发送'}
            </button>
          )}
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

      {/* 待发送图片灯箱（T-87）：发送前缩略图点击放大，只读预览（移除仍走图格 × 按钮） */}
      {pendingLightbox.index !== null && pendingLightbox.images[pendingLightbox.index] ? (
        <ImageLightbox
          images={pendingLightbox.images}
          index={pendingLightbox.index}
          onIndexChange={pendingLightbox.moveTo}
          onClose={pendingLightbox.close}
          testId="chat-pending-lightbox"
          label="待发送图片预览"
        />
      ) : null}
    </div>
  );
}
interface SummaryCardProps {
  /** 摘要记录行（kind=summary，content = 总结产物原文，经 shared parseSummaryJson 解析） */
  message: ChatMessage;
  /** 是否最新一张：仅最新卡随 onRegenerate 下发「重新生成」（T-104 旧卡只读有迹可循） */
  isLatest: boolean;
  /** 重新生成回调（父层下发才有入口；会话中心只读形态不传） */
  onRegenerate?: () => void;
}

/**
 * 任务创建信息卡（T-104 多卡共存）：每条摘要记录行按其时间线位置渲染一张——标题直显 +
 * 描述 Markdown 渲染 + 一键复制（只读）；最新卡随回调带「重新生成」。content 解析失败
 * （理论不发生：hub 仅解析成功才落摘要行）→ 零渲染防脏行占位。
 */
function SummaryCard({ message, isLatest, onRegenerate }: SummaryCardProps): ReactElement | null {
  const summary = parseSummaryJson(message.content);
  const { state: copyState, run: runCopy } = useCopyFeedback();
  if (summary === null) return null;
  // 一键复制源文本 = 标题 + 空行 + 描述（markdown 源码原样，与表单回填内容一致）
  const copyText = `${summary.title}\n\n${summary.description}`;
  return (
    <div className="chat-summary-card" data-testid={`chat-summary-card-${message.id}`}>
      <div className="chat-summary-head">
        <span className="chat-summary-label">任务创建信息</span>
        <button
          type="button"
          className="chat-summary-copy"
          data-testid={`chat-summary-copy-${message.id}`}
          onClick={() => void runCopy(copyText)}
        >
          <Icon name="copy" size={12} />
          {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
        </button>
      </div>
      <p className="chat-summary-title" data-testid={`chat-summary-title-${message.id}`}>
        {summary.title}
      </p>
      <Markdown content={summary.description} className="chat-summary-desc" testId={`chat-summary-desc-${message.id}`} />
      {isLatest && onRegenerate ? (
        <button type="button" className="chat-summary-regen" data-testid="chat-summary-regen" onClick={onRegenerate}>
          <Icon name="rotate-ccw" size={12} />
          重新生成
        </button>
      ) : null}
    </div>
  );
}
