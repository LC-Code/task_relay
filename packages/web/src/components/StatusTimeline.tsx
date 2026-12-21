import type { ReactElement } from 'react';
import { formatDateTime } from '../format';
import type { Message } from '../api/types';

/** 状态时间线：messages kind=status（系统状态迁移记录） */
export function StatusTimeline({ messages }: { messages: Message[] }): ReactElement {
  const items = messages.filter((m) => m.kind === 'status');
  if (items.length === 0) return <></>;
  return (
    <section className="status-timeline" data-testid="status-timeline" aria-label="状态时间线">
      <h3>状态时间线</h3>
      {/* 分区说明（T-40） */}
      <p className="field-hint">系统记录的任务状态流转历史（创建/认领/执行/完成等）</p>
      <ul>
        {items.map((m) => (
          <li key={m.id} data-testid={`status-item-${m.id}`}>
            <span className="tl-time">{formatDateTime(m.created_at)}</span>
            <span className="tl-text">{m.content}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}