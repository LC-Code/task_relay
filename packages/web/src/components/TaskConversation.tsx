import { Fragment, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Icon } from './Icon';
import { isInlineArtifact } from './ArtifactsGallery';
import { parseDiffFiles } from './DiffCommitsPanel';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { Markdown } from './Markdown';
import { ToolActivityBar, type ToolActivityRow } from './ToolActivityBar';
import { formatChatTime, formatDateTime, formatDuration, parseDbTimestamp, parseJsonSafe } from '../format';
import { errorDisplay } from '../errorDisplay';
import { summarizeProgress, type ProgressGroup } from './progress';
import { MessageBubble } from './MessageThread';
import { ProgressBubble } from './EventsPanel';
import type { ApiClient } from '../api/client';
import type { Artifact, Message, Task } from '../api/types';
import type { NormalizedTaskEvent } from '../ws/useTaskEvents';

/** 结果摘要超过该长度折叠为可展开块（沿用原成果区阈值） */
const RESULT_COLLAPSE_LEN = 300;
/** 首条任务消息（用户气泡）超过该行数折叠，提供「展开全文」 */
const PROMPT_COLLAPSE_LINES = 10;
/** T-103「处于底部」判定容差（px）：scrollHeight - scrollTop - clientHeight ≤ 该值视为在底 */
const BOTTOM_TOLERANCE_PX = 24;

export interface TaskConversationProps {
  /** 任务本体：首条任务消息（description + 参考图附图）与末条结果消息（summary/error/diff/commits）数据源 */
  task: Task;
  messages: Message[];
  /** 归一化实时事件流（REST 初始 + WS 增量；useTaskEvents 产出） */
  events: NormalizedTaskEvent[];
  /** 用户参考图（kind=screenshot 内联图）：作首条任务消息气泡的附图 */
  referenceImages: Artifact[];
  /** 效果图（kind=effect 内联图）：作为 Agent 气泡按回传时间进入对话流执行末期 */
  effectImages: Artifact[];
  client: ApiClient;
  /** 终止态（done/failed/cancelled）：禁写（后端 409 terminal_state 守卫） */
  terminal: boolean;
  loading: boolean;
  error: string | null;
  /** question 选项点选答复：POST messages {content: option} */
  onAnswer: (message: Message, option: string) => Promise<void>;
  /** 普通发送：返回 true 表示成功（清空输入框） */
  onSend: (content: string) => Promise<boolean>;
}

/**
 * 对话流条目（详情页全对话化）：首条任务消息（我）/ 效果图（Agent）/ 任务消息（按 author_type 定角色）/
 * 实时进度分组（Agent 角色气泡）/ 末条结果消息（Agent 收尾）。at = 排序时间戳（ms）；
 * 构建顺序 = 任务消息 → 效果图 → 消息 → 进度组 → 结果消息，稳定排序后同刻保持该插入序。
 */
export type ConversationItem =
  | { kind: 'prompt'; at: number }
  | { kind: 'image'; at: number; artifact: Artifact; author: 'user' | 'agent' }
  | { kind: 'message'; at: number; message: Message }
  | { kind: 'progress'; at: number; group: ProgressGroup }
  | { kind: 'result'; at: number };

/** T-118：图条目（连续并排图片气泡的渲染单元） */
type ImageConversationItem = Extract<ConversationItem, { kind: 'image' }>;

/**
 * 时间戳 → ms 排序键（parseDbTimestamp 口径：REST 落库的无时区标记 UTC 串按 UTC 解析、
 * WS 实时帧的 ISO Z 串原样解析——两套口径统一，否则东八区下排序键早 8h 且与 WS 事件错序）；
 * 缺失/不可解析 → +∞（沉底，不抢占既有时间线）。
 */
function timeOf(iso: string | null | undefined): number {
  const t = parseDbTimestamp(iso);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** 末条结果消息是否成立：摘要 / 失败错误 / diff / 提交记录任一存在 */
function taskOutcomeExists(task: Task): boolean {
  const commits = parseJsonSafe<unknown[]>(task.commits_json, []);
  return Boolean(task.result_summary || task.error || task.diff_snapshot) || (Array.isArray(commits) && commits.length > 0);
}

/** 对话组（T-78 紧凑化）：连续同角色普通气泡合并，组头只显示一次角色+中文短时间 */
export interface ConversationGroup {
  author: 'user' | 'agent' | 'system';
  items: ConversationItem[];
}

/** 渲染块 = 对话组（同角色气泡序列）或独立条目（进度/结果卡） */
export type ConversationBlock = ConversationGroup | ConversationItem;

/**
 * 条目 → 对话角色：首条任务消息=我 / 效果图按其 author / 任务消息按 author_type；
 * 进度条目（T-79 执行组）：text/tools 并入 Agent 执行组（相邻 text/tools 交替合并、
 * 组头只出现一次，tools 不渲染气泡），note 注记保留独立居中（打断执行组）；
 * 结果卡为独立块，返回 null 不参与合并。
 */
function authorOf(it: ConversationItem): 'user' | 'agent' | 'system' | null {
  switch (it.kind) {
    case 'prompt':
      return 'user';
    case 'image':
      return it.author;
    case 'message':
      return it.message.author_type;
    case 'progress':
      return it.group.kind === 'note' ? null : 'agent';
    default:
      return null;
  }
}

/** 条目时间源（组头短时间显示）：任务消息=created_at / 图=产物 created_at / 消息=消息 created_at /
 *  进度=分组首事件时间（ms → ISO Z；缺失为 undefined → 组头显示 —） */
function isoOfItem(it: ConversationItem, task: Task): string | null | undefined {
  switch (it.kind) {
    case 'prompt':
      return task.created_at;
    case 'image':
      return it.artifact.created_at;
    case 'message':
      return it.message.created_at;
    case 'progress':
      return Number.isFinite(it.at) ? new Date(it.at).toISOString() : undefined;
    default:
      return undefined;
  }
}

/** 条目稳定 key（组 key 取组首条目 key） */
function itemKey(it: ConversationItem): string {
  switch (it.kind) {
    case 'prompt':
      return 'task-prompt';
    case 'image':
      return `img-${it.artifact.id}`;
    case 'message':
      return `msg-${it.message.id}`;
    case 'progress':
      return `event-${it.group.seq}`;
    case 'result':
      return 'task-result';
  }
}

/**
 * 相邻同角色条目合并为对话组（T-78 同角色气泡 / T-79 执行组）：组头只显示一次角色+时间，
 * 组内紧贴；Agent 进度条目（text/tools）并入执行组，note 注记与结果卡为独立块并打断合并序列。
 * 返回序保持原 items 时间序，组与独立条目混排。
 */
export function groupConversationItems(items: ConversationItem[]): ConversationBlock[] {
  const blocks: ConversationBlock[] = [];
  let current: ConversationGroup | null = null;
  for (const it of items) {
    const author = authorOf(it);
    if (author === null) {
      current = null;
      blocks.push(it);
    } else if (current && current.author === author) {
      current.items.push(it);
    } else {
      current = { author, items: [it] };
      blocks.push(current);
    }
  }
  return blocks;
}

/**
 * 合并任务消息/效果图/消息/进度分组为按时间序的对话流（稳定排序：同刻按 任务消息→图→消息→进度→结果 插入序）。
 * 首条任务消息 = task.description（用户原文）+ 参考图附图，created_at 缺失时 -∞ 抢占流首；
 * 末条结果消息 = summary/error/diff/commits，finished_at 缺失时 +∞ 沉底收尾。
 */
export function buildConversationItems(
  task: Task,
  messages: Message[],
  events: NormalizedTaskEvent[],
  referenceImages: Artifact[],
  effectImages: Artifact[] = [],
): ConversationItem[] {
  const groups = summarizeProgress(events).groups;
  // 分组 seq = 组内首个事件的 seq → 取该事件时间作为分组排序键
  const atOfSeq = new Map(events.map((e) => [e.seq, timeOf(e.createdAt)]));
  const promptAt = parseDbTimestamp(task.created_at);
  const items: ConversationItem[] = [
    ...(task.description || referenceImages.length > 0
      ? [{ kind: 'prompt' as const, at: Number.isNaN(promptAt) ? Number.NEGATIVE_INFINITY : promptAt }]
      : []),
    ...effectImages.map((a): ConversationItem => ({ kind: 'image', at: timeOf(a.created_at), artifact: a, author: 'agent' })),
    ...messages.map((m): ConversationItem => ({ kind: 'message', at: timeOf(m.created_at), message: m })),
    ...groups.map((g): ConversationItem => ({ kind: 'progress', at: atOfSeq.get(g.seq) ?? Number.POSITIVE_INFINITY, group: g })),
    ...(taskOutcomeExists(task) ? [{ kind: 'result' as const, at: timeOf(task.finished_at) }] : []),
  ];
  return items.sort((a, b) => a.at - b.at);
}

/** 首条任务消息（用户气泡）：任务描述原文保留换行（纯文本，不接 Markdown——用户随手写的 #/- 不意外渲染），
 *  超 PROMPT_COLLAPSE_LINES 行折叠并提供「展开全文」；参考图作气泡附图（点击灯箱放大）。
 *  角色与时间由所在对话组组头显示（T-78 组内气泡无头）；气泡 title 悬浮可见完整时间。 */
function TaskPromptBubble({
  task,
  images,
  imgUrls,
  onImageClick,
}: {
  task: Task;
  images: Artifact[];
  imgUrls: Record<number, string>;
  onImageClick: (artifact: Artifact) => void;
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const lines = task.description ? task.description.split('\n') : [];
  const overLimit = lines.length > PROMPT_COLLAPSE_LINES;
  const visibleText = overLimit && !expanded ? lines.slice(0, PROMPT_COLLAPSE_LINES).join('\n') : (task.description ?? '');
  return (
    <div
      className="msg msg-user kind-task-prompt"
      data-testid="msg-task-prompt"
      data-author="user"
      title={formatDateTime(task.created_at)}
    >
      {task.description ? <div className="msg-content msg-prompt-text">{visibleText}</div> : null}
      {overLimit ? (
        <button type="button" className="msg-expand" data-testid="prompt-expand" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起' : `展开全文（共 ${lines.length} 行）`}
        </button>
      ) : null}
      {images.length > 0 ? (
        <div className="msg-attachments">
          {images.map((a) => (
            <span key={a.id} data-testid={`prompt-img-${a.id}`}>
              {imgUrls[a.id] !== undefined ? (
                <button
                  type="button"
                  className="conv-img-btn"
                  aria-label={`放大查看 ${a.filename}`}
                  onClick={() => onImageClick(a)}
                >
                  <img
                    className="conv-img"
                    role="img"
                    data-testid={`artifact-img-${a.id}`}
                    src={imgUrls[a.id]}
                    alt={a.filename}
                  />
                </button>
              ) : (
                <span className="hint">预览加载中…</span>
              )}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 任务完成总结卡（T-93 对话流收尾）：结果去气泡化为独立正式报告卡——读完过程落在报告上。
 * 三态同构：
 * - 完成（done 无 error）：绿框卡，头部「✓ 任务完成总结」+ 右侧 耗时/费用/轮次 元信息；
 * - 失败（error 非空）：红框卡「执行失败」，错误标题 + 详情（errorDisplay 口径），不再是一行红字；
 * - 取消（cancelled 无 error 但有产出残数据）：灰框卡「任务已取消」，防误标完成。
 * 主体 = 结果摘要 Markdown（超 RESULT_COLLAPSE_LEN 折叠保留）；底部统计行
 * 「N 文件 · M 提交 → 见右侧「变更」卡」（变更明细已移右栏终态变更卡，指引合并进卡底）。
 * 数据全部来自现有任务行（result_summary/error/cost_usd/num_turns/started_at/finished_at/
 * diff_snapshot/commits_json），纯渲染层。
 */
function TaskSummaryCard({ task }: { task: Task }): ReactElement {
  const failed = Boolean(task.error);
  const cancelled = !failed && task.status === 'cancelled';
  const err = errorDisplay(task.error);
  const commits = parseJsonSafe<Array<{ sha: string; message: string }>>(task.commits_json, []);
  const commitList = Array.isArray(commits) ? commits : [];
  const fileCount = task.diff_snapshot ? parseDiffFiles(task.diff_snapshot).length : 0;
  // 执行耗时：started_at → finished_at（缺 started_at 回落 created_at；任一缺失不显示）
  const startMs = parseDbTimestamp(task.started_at ?? task.created_at);
  const endMs = parseDbTimestamp(task.finished_at);
  const duration = !Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs ? formatDuration(endMs - startMs) : null;
  const meta = [
    ...(duration ? [`耗时 ${duration}`] : []),
    ...(task.cost_usd !== null ? [`$${task.cost_usd.toFixed(2)}`] : []),
    ...(task.num_turns !== null ? [`${task.num_turns} 轮`] : []),
  ].join(' · ');
  const stats = [
    ...(fileCount > 0 ? [`${fileCount} 文件`] : []),
    ...(commitList.length > 0 ? [`${commitList.length} 提交`] : []),
  ].join(' · ');
  const title = failed ? '执行失败' : cancelled ? '任务已取消' : '任务完成总结';
  const badge = failed ? 'circle-x' : cancelled ? 'ban' : 'circle-check';
  return (
    <section
      className={`task-summary-card${failed ? ' summary-fail' : cancelled ? ' summary-cancel' : ''}`}
      data-testid="msg-result"
      aria-label={title}
    >
      <div className="summary-head">
        <span className={`summary-badge${failed ? ' badge-fail' : cancelled ? ' badge-cancel' : ''}`}>
          <Icon name={badge} size={13} />
        </span>
        <span className="summary-title">{title}</span>
        {meta ? (
          <span className="summary-meta" data-testid="summary-meta" title="执行耗时 / 费用 / 对话轮次">
            {meta}
          </span>
        ) : null}
      </div>
      {failed && err ? (
        <div className="msg-error" data-testid="result-error">
          <div className="msg-error-title">{err.title}</div>
          {err.body ? <div className="msg-error-body">{err.body}</div> : null}
        </div>
      ) : null}
      {task.result_summary ? (
        task.result_summary.length > RESULT_COLLAPSE_LEN ? (
          <details className="result-summary" data-testid="result-summary">
            <summary>结果摘要（展开查看全文）</summary>
            {/* 结果摘要经共享 Markdown 组件渲染（XSS 安全：raw HTML 丢弃/链接限 http(s)/图片不渲染） */}
            <Markdown content={task.result_summary} className="result-summary-md" />
          </details>
        ) : (
          <Markdown content={task.result_summary} className="result-summary-md" testId="result-summary" />
        )
      ) : null}
      {stats ? (
        <p className="summary-stats" data-testid="summary-stats" title="变更明细见右侧边栏「变更」卡（终态接力）">
          本次变更 {stats} → 见右侧「变更」卡
        </p>
      ) : null}
    </section>
  );
}

/**
 * 任务对话流（T-45 起进度并入对话；详情页全对话化后为页面主体唯一动线）——
 * 两个对话角色（我=右侧 / Agent=左侧 / 系统注记=居中），一场完整对话：
 * 首条任务消息（我，描述+参考图）→ 实时进度/消息/效果图 → 收尾完成总结卡（T-93：
 * 独立报告卡，变更明细移右侧边栏终态变更卡）。
 * T-78 紧凑化：相邻同角色气泡合并为对话组（组头只显示一次角色+中文短时间，组内紧贴同宽、
 * 逐条完整时间 hover）；T-79 降噪：Agent 进度 text/tools 合并为执行组（组头一次、工具气泡与
 * 逐条明细隐藏——文件改动见右栏 Changes 卡），note 注记保留居中、结果卡独立；
 * T-88：执行组叙述改微信式「一段落一气泡」（.exec-text 气泡形态、贴内容宽、组头仍一次）；
 * 执行期 Agent 最新记录下钉工具活动条（活体信号，终态直接隐藏）。
 * 顶部统计行删除。标题行说明折叠为 ⓘ 悬浮提示；写入框固定在对话底部（终止态移除、撑满卡宽）。
 * 气泡原语复用 MessageBubble / ProgressBubble（与独立区块形态共用渲染）。
 * T-103 停留位置：打开即滚底（非终态首屏见最新进度、终态首屏见结果摘要卡）；处于底部时
 * 新消息跟随滚底，上翻阅读不打断且现底部居中「回到底部」悬浮箭头（半透明→悬浮提透明度→点击滚底）。
 */
export function TaskConversation({
  task,
  messages,
  events,
  referenceImages,
  effectImages,
  client,
  terminal,
  loading,
  error,
  onAnswer,
  onSend,
}: TaskConversationProps): ReactElement {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [imgUrls, setImgUrls] = useState<Record<number, string>>({});
  /** 对话图灯箱：index 指向 lightboxImages（首条消息附图在前、效果图在后） */
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const items = useMemo(
    () => buildConversationItems(task, messages, events, referenceImages, effectImages),
    [task, messages, events, referenceImages, effectImages],
  );
  /** 相邻同角色条目合并为对话组（T-78/T-79 执行组），note/结果卡独立成块 */
  const blocks = useMemo(() => groupConversationItems(items), [items]);
  /** 活动条数据（T-88）：事件流展开工具调用明细（工具名 + 目标，保持事件序）；REST 初始 + WS 增量同源 */
  const toolRows = useMemo(() => {
    const rows: ToolActivityRow[] = [];
    for (const g of summarizeProgress(events).groups) {
      if (g.kind === 'tools') {
        for (const it of g.items) rows.push({ seq: it.seq, tool: it.tool, target: it.target });
      }
    }
    return rows;
  }, [events]);
  /** 活动条挂点（T-88）：最后一个 Agent 对话组块的下标（钉在 Agent 最新记录下）；-1 = 无 Agent 记录 */
  const activityIdx = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const b = blocks[i];
      if ('items' in b && b.author === 'agent') return i;
    }
    return -1;
  }, [blocks]);

  /**
   * T-103 停留位置：message-thread 为滚动容器。atBottomRef = effect 内即时判定源，
   * atBottom state 驱动「回到底部」悬浮箭头显隐（双源：ref 保 effect 读最新值、state 驱动渲染）。
   * 规则：挂载/切换任务强制滚底（非终态首屏见最新进度、终态首屏见结果摘要卡）；
   * 处于底部时新内容跟随滚底；上翻阅读不强制跟随（箭头出现）。
   */
  const threadRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const setThreadAtBottom = (value: boolean): void => {
    atBottomRef.current = value;
    setAtBottom(value);
  };

  /** 线程滚底（首屏/跟随/点击回到底部共用出口） */
  const scrollThreadToBottom = (): void => {
    setThreadAtBottom(true);
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  /** onScroll：刷新到底判定——上翻阅读置 false（箭头出现），滚回底部置 true（恢复跟随） */
  const handleThreadScroll = (): void => {
    const el = threadRef.current;
    if (!el) return;
    const at = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_TOLERANCE_PX;
    if (at !== atBottomRef.current) setThreadAtBottom(at);
  };

  // 首屏滚底：挂载与切换任务（public_id 变化）时强制滚底；图预览异步加载撑高气泡后由跟随 effect 再滚
  useEffect(() => {
    scrollThreadToBottom();
  }, [task.public_id]);

  // 处于底部时新内容（消息/进度/效果图/图预览加载）到达跟随滚底；上翻阅读（atBottom=false）不打断
  useEffect(() => {
    if (!atBottomRef.current) return;
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items, imgUrls]);

  /**
   * 单条目渲染：组内（inGroup）气泡一律无头（角色+时间由组头显示一次），气泡 title 悬浮完整时间；
   * 执行组内进度条目特殊形态——text=无头叙述段落、tools=不渲染（T-79 降噪，改动文件见右栏 Changes 卡）；
   * note 注记保留 ProgressBubble 居中形态。返回 null = 该条目不产生 DOM（组内占位条目）。
   */
  const renderItem = (it: ConversationItem, inGroup: boolean): ReactElement | null => {
    if (it.kind === 'prompt') {
      return (
        <TaskPromptBubble key="task-prompt" task={task} images={referenceImages} imgUrls={imgUrls} onImageClick={openLightbox} />
      );
    }
    if (it.kind === 'result') {
      return <TaskSummaryCard key="task-result" task={task} />;
    }
    if (it.kind === 'image') {
      return renderImagesBubble([it]);
    }
    if (it.kind === 'message') {
      return (
        <MessageBubble
          key={it.message.id}
          message={it.message}
          terminal={terminal}
          busy={busy}
          onAnswer={onAnswer}
          hideHead={inGroup}
          timeTitle={formatDateTime(it.message.created_at)}
        />
      );
    }
    if (it.group.kind === 'text') {
      // 执行组内叙述段落（T-88 微信式逐段气泡）：气泡底/边框/圆角/配色与 Agent 消息气泡同款
      // （.msg .msg-agent），贴内容宽；无独立头部（角色+时间由组头承担一次）；
      // 保留 event-<seq> testid（断线补传契约 wsReconnect.tp 按其计数）与悬浮完整时间
      return (
        <div
          key={`event-${it.group.seq}`}
          className="msg msg-agent exec-text"
          data-testid={`event-${it.group.seq}`}
          data-author="agent"
          title={Number.isFinite(it.at) ? formatDateTime(new Date(it.at).toISOString()) : undefined}
        >
          <Markdown content={it.group.text} className="msg-md event-body" />
        </div>
      );
    }
    if (it.group.kind === 'tools') {
      // 工具气泡与逐条明细隐藏（T-79）：工具名对用户零信息，文件改动聚合在右栏 Changes 卡
      return null;
    }
    return <ProgressBubble key={it.group.seq} group={it.group} at={it.at} />;
  };

  /**
   * T-118 图片气泡：连续多张图并入同一气泡并排（.conv-imgs flex 行内、超宽自动换行），
   * 气泡宽度贴内容（.msg.kind-images width: fit-content，覆写组内 .msg width:100% 拉伸）；
   * 单图同构（一格）。testid 粒度不变：msg-img-<id> 在图格、artifact-img-<id> 在 img（点击开灯箱）。
   */
  const renderImagesBubble = (run: ImageConversationItem[]): ReactElement => {
    const author = run[0].author;
    return (
      <div
        key={`msg-imgs-${run[0].artifact.id}`}
        className={`msg msg-${author} kind-images`}
        data-author={author}
        title={formatDateTime(run[0].artifact.created_at)}
      >
        <div className="conv-imgs">
          {run.map((it) => {
            const a = it.artifact;
            return (
              <span
                key={a.id}
                className="conv-img-cell"
                data-testid={`msg-img-${a.id}`}
                title={formatDateTime(a.created_at)}
              >
                {imgUrls[a.id] !== undefined ? (
                  <button
                    type="button"
                    className="conv-img-btn"
                    aria-label={`放大查看 ${a.filename}`}
                    onClick={() => openLightbox(a)}
                  >
                    <img className="conv-img" role="img" data-testid={`artifact-img-${a.id}`} src={imgUrls[a.id]} alt={a.filename} />
                  </button>
                ) : (
                  <span className="hint">预览加载中…</span>
                )}
              </span>
            );
          })}
        </div>
      </div>
    );
  };

  /**
   * T-118 组内主体渲染：时间序相邻的图条目归并进同一图片气泡（夹叙述/消息则分属两气泡），
   * 其余条目逐条 renderItem（tools 组返回 null 跳过，行为与原 map 一致）。
   */
  const renderGroupBody = (its: ConversationItem[]): ReactElement[] => {
    const out: ReactElement[] = [];
    let run: ImageConversationItem[] = [];
    const flushRun = (): void => {
      if (run.length > 0) out.push(renderImagesBubble(run));
      run = [];
    };
    for (const it of its) {
      if (it.kind === 'image') {
        run.push(it);
        continue;
      }
      flushRun();
      const el = renderItem(it, true);
      if (el !== null) out.push(el);
    }
    flushRun();
    return out;
  };

  // 对话图预览（首条消息附图 + 效果图）：认证取回 blob → objectURL（与附件画廊同机制；下载端点需 Authorization 头）
  const conversationImages = useMemo(() => [...referenceImages, ...effectImages], [referenceImages, effectImages]);
  useEffect(() => {
    let cancelled = false;
    for (const a of conversationImages) {
      if (!isInlineArtifact(a) || imgUrls[a.id] !== undefined) continue;
      client
        .fetchArtifact(a.id)
        .then((blob) => {
          if (cancelled) return;
          const url = URL.createObjectURL(blob);
          setImgUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: url }));
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [conversationImages, client, imgUrls]);

  // 灯箱可导航序列 = 已加载预览的对话图（附图在前、效果图在后，与打开位置一致）
  const lightboxImages: LightboxImage[] = conversationImages
    .filter((a) => imgUrls[a.id] !== undefined)
    .map((a) => ({ id: a.id, url: imgUrls[a.id] as string, alt: a.filename }));

  const openLightbox = (a: Artifact): void => {
    const idx = lightboxImages.findIndex((im) => im.id === a.id);
    setLightboxIndex(idx >= 0 ? idx : null);
  };

  const send = async (): Promise<void> => {
    const content = draft.trim();
    if (!content || busy) return;
    setBusy(true);
    try {
      const ok = await onSend(content);
      if (ok) setDraft('');
    } finally {
      setBusy(false);
    }
  };

  // 第三方 conform 契约（wsReconnect.tp）：实时进度容器 testid 保留为 events-panel；T-45 起进度气泡并入对话流
  return (
    <section className="task-conversation" data-testid="events-panel" aria-label="对话">
      {/* 标题行只留一行「对话」，分区说明折叠为 ⓘ 悬浮提示（T-78：教学文案不再常驻占纵向空间） */}
      <h3>
        对话
        <span
          className="conv-info"
          data-testid="conv-info"
          aria-label="对话区说明"
          title="这场对话即任务全程：任务内容为首条消息，执行进度与效果图按时间序跟进，收尾为完成总结卡（变更明细见右侧「变更」卡）；执行期间可发消息向 Agent 补充指令；Agent 提问时点选选项或在下方输入框答复"
        >
          i
        </span>
      </h3>
      {loading ? <p className="hint">加载进度…</p> : null}
      {error ? <p className="form-error">进度加载失败：{error}</p> : null}

      {/* T-103：滚动区定位容器（「回到底部」悬浮箭头的定位锚点） */}
      <div className="conv-scroll-area">
        <div className="message-thread" data-testid="message-thread" ref={threadRef} onScroll={handleThreadScroll}>
          {items.length === 0 ? <p className="empty">暂无消息</p> : null}
          {blocks.map((block, idx) => {
            if ('items' in block) {
              // T-79：纯工具组（无叙述/消息）整组不渲染——组头不留孤儿（改动见右栏 Changes 卡）
              const visible = block.items.filter((it) => !(it.kind === 'progress' && it.group.kind === 'tools'));
              // T-88：活动条钉在 Agent 最新记录下（仅最后一个 Agent 组块挂）；终态不渲染；
              // 组自身不渲染（纯工具组）时活动条单独占位（时序位置仍在 Agent 最新记录处）
              const bar = idx === activityIdx && !terminal ? <ToolActivityBar key="tool-activity" rows={toolRows} /> : null;
              if (visible.length === 0) return bar;
              return (
                <Fragment key={`grp-${itemKey(block.items[0])}`}>
                  <div
                    className={`msg-group group-${block.author}`}
                    data-testid={`msg-group-${itemKey(block.items[0])}`}
                  >
                    <div className="group-head">
                      <span className="msg-author">
                        {block.author === 'system' ? '系统' : block.author === 'user' ? '我' : 'Agent'}
                      </span>
                      <span className="msg-time">{formatChatTime(isoOfItem(block.items[0], task))}</span>
                    </div>
                    <div className="group-body">{renderGroupBody(block.items)}</div>
                  </div>
                  {bar}
                </Fragment>
              );
            }
            return renderItem(block, false);
          })}
        </div>
        {/* T-103 回到底部：仅未处于底部时出现；对话区底边水平居中悬浮（输入框上方；
            终态无输入框则贴对话卡底边）；默认半透明、悬浮提透明度、点击滚底 */}
        {atBottom ? null : (
          <button
            type="button"
            className="conv-scroll-bottom"
            data-testid="conv-scroll-bottom"
            aria-label="回到底部"
            title="回到底部"
            onClick={scrollThreadToBottom}
          >
            <Icon name="arrow-down" size={16} />
          </button>
        )}
      </div>

      {terminal ? (
        <p className="form-error" data-testid="terminal-hint">
          任务已终止（done/failed/cancelled），不能再发送消息。
        </p>
      ) : (
        <div className="composer">
          <textarea
            aria-label="消息内容"
            data-testid="message-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={busy ? '发送中…' : '输入消息…'}
            rows={2}
          />
          <button type="button" data-testid="message-send" disabled={busy || draft.trim() === ''} onClick={() => void send()}>
            <Icon name="send" />
            发送
          </button>
        </div>
      )}

      {lightboxIndex !== null && lightboxImages[lightboxIndex] ? (
        <ImageLightbox
          images={lightboxImages}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
          testId="conv-image-lightbox"
          label="对话图片预览"
        />
      ) : null}
    </section>
  );
}
