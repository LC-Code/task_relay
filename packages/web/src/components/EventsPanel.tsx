import { useMemo, type ReactElement } from 'react';
import type { NormalizedTaskEvent } from '../ws/useTaskEvents';
import { groupLabel, summarizeProgress } from './progress';

/**
 * 实时进度流（聚焦视图）：统计行 + text 叙述段落 + 连续工具调用合并折叠组
 * （组内保留逐条 event-{seq} 行）+ status/gap note；tool_result 噪音折叠不展示。
 */
export function EventsPanel({ events, loading, error }: { events: NormalizedTaskEvent[]; loading: boolean; error: string | null }): ReactElement {
  const view = useMemo(() => summarizeProgress(events), [events]);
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
      {view.groups.map((g) => {
        if (g.kind === 'text') {
          return (
            <article key={g.seq} className="event event-text" data-testid={`event-${g.seq}`}>
              <div className="event-body">{g.text}</div>
            </article>
          );
        }
        if (g.kind === 'tools') {
          return (
            <details key={g.seq} className="event event-tools" data-testid={`event-group-${g.seq}`}>
              <summary data-testid="group-summary">{groupLabel(g.items)}</summary>
              <div className="event-body">
                {g.items.map((it) => (
                  <div key={it.seq} className="tool-call" data-testid={`event-${it.seq}`}>
                    <code>{it.tool}</code>
                    {it.target ? <span className="tool-target">{it.target}</span> : null}
                  </div>
                ))}
              </div>
            </details>
          );
        }
        return (
          <article key={g.seq} className="event event-note" data-testid={`event-${g.seq}`}>
            <div className="event-body">
              {g.label}: {g.body}
            </div>
          </article>
        );
      })}
    </section>
  );
}