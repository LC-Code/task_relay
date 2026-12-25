import { useMemo, type ReactElement } from 'react';
import { formatChatTime, parseDbTimestamp } from '../format';
import { Markdown } from './Markdown';
import type { NormalizedTaskEvent } from '../ws/useTaskEvents';
import { groupLabel, summarizeProgress, type ProgressGroup } from './progress';

export interface ProgressBubbleProps {
  group: ProgressGroup;
  /** 气泡头部时间（分组首事件时间戳 ms）；缺失不渲染时间 */
  at?: number;
}

/** 进度气泡头部时间：有限 ms 才渲染（+∞ 沉底条目无时间可显）；中文短格式（T-78） */
function timeLabel(at: number | undefined): string | undefined {
  return at !== undefined && Number.isFinite(at) ? formatChatTime(new Date(at).toISOString()) : undefined;
}

/**
 * 单条进度气泡：text=Agent 叙述；tools=连续工具调用合并折叠组；note=状态/缺口居中注记。
 * text 叙述接共享 Markdown（Agent 产 markdown 叙述；组件保证安全——raw HTML 转义字面文本，
 * 第三方安全审计 xss.tp 覆盖）；tools/note 保持短语级纯文本。
 * 页面不直接消费本组件与 EventsPanel：任务详情走 TaskConversation 对话流合并渲染，
 * 二者保留作为进度气泡原语与第三方审计入口。
 */
export function ProgressBubble({ group, at }: ProgressBubbleProps): ReactElement {
  const time = timeLabel(at);
  if (group.kind === 'text') {
    return (
      <article className="msg msg-agent event event-text" data-testid={`event-${group.seq}`} data-author="agent">
        <div className="msg-head">
          <span className="msg-author">Agent</span>
          {time ? <span className="msg-time">{time}</span> : null}
        </div>
        <Markdown content={group.text} className="msg-md event-body" />
      </article>
    );
  }
  if (group.kind === 'tools') {
    return (
      <div className="msg msg-agent event event-tools" data-author="agent">
        <div className="msg-head">
          <span className="msg-author">Agent</span>
          {time ? <span className="msg-time">{time}</span> : null}
        </div>
        <details data-testid={`event-group-${group.seq}`}>
          <summary data-testid="group-summary">{groupLabel(group.items)}</summary>
          <div className="event-body">
            {group.items.map((it) => (
              <div key={it.seq} className="tool-call" data-testid={`event-${it.seq}`}>
                <code>{it.tool}</code>
                {it.target ? <span className="tool-target">{it.target}</span> : null}
              </div>
            ))}
          </div>
        </details>
      </div>
    );
  }
  return (
    <article className="msg msg-system event event-note" data-testid={`event-${group.seq}`} data-author="system">
      <div className="event-body">
        {group.label}: {group.body}
      </div>
    </article>
  );
}

/**
 * 实时进度流（独立区块形态）：统计行 + 进度气泡序列。
 * 页面已改走 TaskConversation 对话流（T-45）；本组件保留供第三方安全审计直接渲染（xss.tp），
 * 其 section testid 为第三方断线重连审计（wsReconnect.tp）的 events-panel 契约。
 */
export function EventsPanel({ events, loading, error }: { events: NormalizedTaskEvent[]; loading: boolean; error: string | null }): ReactElement {
  const view = useMemo(() => summarizeProgress(events), [events]);
  const atOfSeq = useMemo(() => {
    const map = new Map<number, number>();
    for (const ev of events) {
      // parseDbTimestamp 口径：REST 落库无标记 UTC 串按 UTC、WS ISO Z 串原样（修正东八区早 8h）
      const t = parseDbTimestamp(ev.createdAt);
      map.set(ev.seq, Number.isNaN(t) ? Number.POSITIVE_INFINITY : t);
    }
    return map;
  }, [events]);
  const hasEvents = events.length > 0;
  return (
    <section className="events-panel" data-testid="events-panel" aria-label="实时进度">
      <h3>实时进度</h3>
      {/* 分区说明（T-40）：进度流内容与读法 */}
      <p className="field-hint">Agent 执行过程的实时事件流：文本叙述与工具调用记录（可展开），执行中自动刷新</p>
      {loading ? <p className="hint">加载事件…</p> : null}
      {error ? <p className="form-error">进度加载失败：{error}</p> : null}
      {!loading && !error && !hasEvents ? <p className="empty">暂无事件</p> : null}
      {!loading && !error && hasEvents ? (
        <p className="progress-stats" data-testid="progress-stats">
          文本 {view.stats.texts} · 工具调用 {view.stats.toolCalls}
          {view.stats.notes > 0 ? ` · 其他 ${view.stats.notes}` : ''}
        </p>
      ) : null}
      {!loading && !error && hasEvents && view.groups.length === 0 ? <p className="empty">暂无可展示进度（过程事件已折叠）</p> : null}
      {view.groups.map((g) => (
        <ProgressBubble key={g.seq} group={g} at={atOfSeq.get(g.seq)} />
      ))}
    </section>
  );
}