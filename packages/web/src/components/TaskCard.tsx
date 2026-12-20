import type { CSSProperties, ReactElement } from 'react';
import { formatTaskElapsed } from '../format';
import { PRIORITY_LABELS } from '../constants';
import type { Task } from '../api/types';

export interface TaskCardProps {
  task: Task;
  agentName?: string | null;
  now?: number;
}

/** 便利贴确定旋转角（id 哈希 → 微小倾角，墙贴质感） */
const ROTATIONS = [-2.5, -1.5, -0.5, 0.5, 1.5, 2.5];
function rotOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return ROTATIONS[h % ROTATIONS.length] ?? 0;
}

/** 看板便利贴：每任务一张贴于阶段泳道（颜色=优先级，微倾角，悬停扶正） */
export function TaskCard({ task, agentName, now }: TaskCardProps): ReactElement {
  const chained = task.followup_of !== null || task.parent_source !== null;
  return (
    <a
      className={`task-note note-p-${task.priority}`}
      style={{ '--rot': `${rotOf(task.public_id)}deg` } as CSSProperties}
      href={`#/task/${task.public_id}`}
      data-testid={`task-${task.public_id}`}
    >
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