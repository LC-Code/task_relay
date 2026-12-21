import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { Icon } from './Icon';
import { isInlineArtifact } from './ArtifactsGallery';
import { formatDateTime } from '../format';
import { summarizeProgress, type ProgressGroup } from './progress';
import { MessageBubble } from './MessageThread';
import { ProgressBubble } from './EventsPanel';
import type { ApiClient } from '../api/client';
import type { Artifact, Message } from '../api/types';
import type { NormalizedTaskEvent } from '../ws/useTaskEvents';

export interface TaskConversationProps {
  messages: Message[];
  /** 归一化实时事件流（REST 初始 + WS 增量；useTaskEvents 产出） */
  events: NormalizedTaskEvent[];
  /** 用户参考图（kind=screenshot 内联图）：作为我方气泡进入对话首位 */
  referenceImages: Artifact[];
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
 * 对话流条目：参考图（我方）/ 任务消息（按 author_type 定角色）/ 实时进度分组（Agent 角色气泡）。
 * at = 排序时间戳（ms）；构建顺序 = 参考图 → 消息 → 进度组，稳定排序后同刻保持该插入序。
 */
export type ConversationItem =
  | { kind: 'image'; at: number; artifact: Artifact }
  | { kind: 'message'; at: number; message: Message }
  | { kind: 'progress'; at: number; group: ProgressGroup };

/** ISO → ms 排序键；缺失/不可解析 → +∞（沉底，不抢占既有时间线） */
function timeOf(iso: string | null | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** 合并参考图/消息/进度分组为按时间序的对话流（稳定排序：同刻按 图→消息→进度 插入序） */
export function buildConversationItems(
  messages: Message[],
  events: NormalizedTaskEvent[],
  referenceImages: Artifact[],
): ConversationItem[] {
  const groups = summarizeProgress(events).groups;
  // 分组 seq = 组内首个事件的 seq → 取该事件时间作为分组排序键
  const atOfSeq = new Map(events.map((e) => [e.seq, timeOf(e.createdAt)]));
  const items: ConversationItem[] = [
    ...referenceImages.map((a): ConversationItem => ({ kind: 'image', at: timeOf(a.created_at), artifact: a })),
    ...messages.map((m): ConversationItem => ({ kind: 'message', at: timeOf(m.created_at), message: m })),
    ...groups.map((g): ConversationItem => ({ kind: 'progress', at: atOfSeq.get(g.seq) ?? Number.POSITIVE_INFINITY, group: g })),
  ];
  return items.sort((a, b) => a.at - b.at);
}

/**
 * 任务对话流（T-45）：两个对话角色（我=右侧 / Agent=左侧 / 系统注记=居中）——
 * 用户参考图、任务消息、实时进度（text 叙述 / 连续工具调用合并组 / 状态注记）按时间序合并为
 * 「发送消息」形态的气泡流，写入框固定在对话底部（终止态移除）；progress-stats 统计行保留。
 * 气泡原语复用 MessageBubble / ProgressBubble（与独立区块形态共用渲染）。
 */
export function TaskConversation({
  messages,
  events,
  referenceImages,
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
  const view = useMemo(() => summarizeProgress(events), [events]);
  const items = useMemo(() => buildConversationItems(messages, events, referenceImages), [messages, events, referenceImages]);

  // 参考图预览：认证取回 blob → objectURL（与附件画廊同机制；下载端点需 Authorization 头）
  useEffect(() => {
    let cancelled = false;
    for (const a of referenceImages) {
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
  }, [referenceImages, client, imgUrls]);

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
      <h3>对话</h3>
      {/* 分区说明（T-40/T-45）：对话流内容与读法 */}
      <p className="field-hint">
        我与 Agent 的实时对话：执行进度按时间序以消息形式进入对话；执行期间可发消息向 Agent 补充指令；Agent
        提问时点选选项或在下方输入框答复
      </p>
      {loading ? <p className="hint">加载进度…</p> : null}
      {error ? <p className="form-error">进度加载失败：{error}</p> : null}
      {!loading && !error && events.length > 0 ? (
        <p className="progress-stats" data-testid="progress-stats">
          文本 {view.stats.texts} · 工具调用 {view.stats.toolCalls}
          {view.stats.notes > 0 ? ` · 其他 ${view.stats.notes}` : ''}
        </p>
      ) : null}

      <div className="message-thread" data-testid="message-thread">
        {items.length === 0 ? <p className="empty">暂无消息</p> : null}
        {items.map((it) => {
          if (it.kind === 'image') {
            const a = it.artifact;
            return (
              <div key={`img-${a.id}`} className="msg msg-user kind-image" data-testid={`msg-img-${a.id}`} data-author="user">
                <div className="msg-head">
                  <span className="msg-author">我</span>
                  <span className="msg-time">{formatDateTime(a.created_at)}</span>
                </div>
                {imgUrls[a.id] !== undefined ? (
                  <img className="conv-img" role="img" data-testid={`artifact-img-${a.id}`} src={imgUrls[a.id]} alt={a.filename} />
                ) : (
                  <span className="hint">预览加载中…</span>
                )}
              </div>
            );
          }
          if (it.kind === 'message') {
            return (
              <MessageBubble key={it.message.id} message={it.message} terminal={terminal} busy={busy} onAnswer={onAnswer} />
            );
          }
          return <ProgressBubble key={it.group.seq} group={it.group} at={it.at} />;
        })}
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
    </section>
  );
}