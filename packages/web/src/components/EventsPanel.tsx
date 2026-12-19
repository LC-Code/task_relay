import type { ReactElement } from 'react';
import type { NormalizedTaskEvent } from '../ws/useTaskEvents';

const TYPE_LABELS: Record<string, string> = {
  text: '文本',
  tool_use: '工具调用',
  tool_result: '工具结果',
  gap: '事件缺口',
  status: '状态',
};

function eventBody(ev: NormalizedTaskEvent): string {
  switch (ev.type) {
    case 'text': {
      const text = ev.payload.text;
      return typeof text === 'string' ? text : JSON.stringify(ev.payload);
    }
    case 'tool_use': {
      const name = typeof ev.payload.name === 'string' ? ev.payload.name : 'tool';
      const input = ev.payload.input !== undefined ? JSON.stringify(ev.payload.input) : '';
      return input ? `${name} ${input}` : name;
    }
    default:
      return JSON.stringify(ev.payload);
  }
}

/** 实时进度流：task.event 折叠显示（text/tool_use 重点渲染） */
export function EventsPanel({ events, loading, error }: { events: NormalizedTaskEvent[]; loading: boolean; error: string | null }): ReactElement {
  return (
    <section className="events-panel" data-testid="events-panel" aria-label="实时进度">
      <h3>实时进度</h3>
      {loading ? <p className="hint">加载事件…</p> : null}
      {error ? <p className="form-error">进度加载失败：{error}</p> : null}
      {!loading && events.length === 0 && !error ? <p className="empty">暂无事件</p> : null}
      {events.map((ev) => (
        <details key={ev.seq} className={`event event-${ev.type}`} data-testid={`event-${ev.seq}`}>
          <summary>
            #{ev.seq} {TYPE_LABELS[ev.type] ?? ev.type}
          </summary>
          <div className="event-body">{eventBody(ev)}</div>
        </details>
      ))}
    </section>
  );
}