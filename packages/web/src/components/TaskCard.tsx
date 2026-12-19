import type { ReactElement } from 'react';
import { formatTaskElapsed } from '../format';
import { PRIORITY_LABELS } from '../constants';
import type { Task } from '../api/types';

export interface TaskCardProps {
  task: Task;
  agentName?: string | null;
  now?: number;
}

/** 看板卡片：public_id/title/agent/priority/耗时/接续链/自动提交标记 */
export function TaskCard({ task, agentName, now }: TaskCardProps): ReactElement {
  const chained = task.followup_of !== null || task.parent_source !== null;
  return (
    <a className="task-card" href={`#/task/${task.public_id}`} data-testid={`task-${task.public_id}`}>
      <div className="task-card-head">
        <span className="task-pid">{task.public_id}</span>
        <span className={`priority priority-${task.priority}`}>{PRIORITY_LABELS[task.priority]}</span>
      </div>
      <div className="task-title">{task.title}</div>
      <div className="task-meta">
        {agentName ? <span data-testid="card-agent">{agentName}</span> : null}
        <span data-testid="elapsed" title="耗时">
          {formatTaskElapsed(task, now ?? Date.now())}
        </span>
        {chained ? (
          <span className="mark" data-testid="followup-mark" title="接续链任务">
            接续
          </span>
        ) : null}
        {task.auto_commit_push === 1 ? (
          <span className="mark" data-testid="autocommit-mark" title="自动提交推送">
            自动提交
          </span>
        ) : null}
      </div>
    </a>
  );
}