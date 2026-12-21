import type { CSSProperties, ReactElement } from 'react';
import { Icon } from './Icon';
import { isTerminal } from '@taskrelay/shared';
import { formatTaskElapsed } from '../format';
import { PRIORITY_LABELS } from '../constants';
import type { Task } from '../api/types';

export interface TaskCardProps {
  task: Task;
  agentName?: string | null;
  now?: number;
  /** 接续链·上任务（BoardPage 从看板列表派生注入）：可解析 → 标记展示具体编号；null/缺失 → 泛化「接续」 */
  parentPublicId?: string | null;
  /** 接续链·下级任务（followup_of 指向本任务的直接下级）：非空 → 渲染「下级」编号 chips */
  childTasks?: Task[];
  /** 便签动作（BoardPage 注入）：待认领任务显示「编辑」；终止态未归档任务显示「归档」 */
  onEdit?: (task: Task) => void;
  onArchive?: (task: Task) => void;
}

/** 便利贴确定旋转角（id 哈希 → 微小倾角，墙贴质感） */
const ROTATIONS = [-2.5, -1.5, -0.5, 0.5, 1.5, 2.5];
function rotOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return ROTATIONS[h % ROTATIONS.length] ?? 0;
}

/**
 * 看板便利贴：每任务一张贴于阶段泳道（颜色=优先级，微倾角，悬停扶正）。
 * 结构：整卡链接层（导航详情）+ 底部动作行（编辑=待认领 / 归档=终止态未归档，
 * 与 Hub 端点守卫一致：archive 仅终止态、edit 仅 pending）。动作按钮为链接层兄弟节点（非嵌套交互元素）。
 * 接续链：上任务编号可解析时「接续 T-x」标记具体化（不可解析回退泛化「接续」）；
 * 有直接下级时渲染「下级 T-y T-z」chips（绿调区别于上任务标记，悬停显下级标题）。
 */
export function TaskCard({ task, agentName, now, parentPublicId, childTasks, onEdit, onArchive }: TaskCardProps): ReactElement {
  const chained = task.followup_of != null || task.parent_source != null;
  const kids = childTasks ?? [];
  const canEdit = onEdit !== undefined && task.status === 'pending';
  const canArchive = onArchive !== undefined && isTerminal(task.status) && task.archived_at === null;
  return (
    <div
      className={`task-note note-p-${task.priority}`}
      style={{ '--rot': `${rotOf(task.public_id)}deg` } as CSSProperties}
      data-testid={`task-${task.public_id}`}
    >
      <a className="task-note-body" href={`#/task/${task.public_id}`}>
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
          {parentPublicId ? (
            <span className="mark" data-testid="followup-mark" title={`上任务：${parentPublicId}`}>
              接续 {parentPublicId}
            </span>
          ) : chained ? (
            <span className="mark" data-testid="followup-mark" title="接续链任务">
              接续
            </span>
          ) : null}
          {kids.length > 0 ? (
            <span
              className="mark mark-children"
              data-testid="followup-children"
              title={kids.map((c) => `下级：${c.public_id} ${c.title}`).join('\n')}
            >
              下级
              {kids.map((c) => (
                <span key={c.public_id} className="mark-child" data-testid={`followup-child-${c.public_id}`} title={c.title}>
                  {c.public_id}
                </span>
              ))}
            </span>
          ) : null}
          {task.auto_commit_push === 1 ? (
            <span className="mark" data-testid="autocommit-mark" title="自动提交推送">
              自动提交
            </span>
          ) : null}
        </div>
      </a>
      {canEdit || canArchive ? (
        <div className="task-note-actions">
          {canEdit ? (
            <button type="button" data-testid={`edit-${task.public_id}`} title="编辑任务" onClick={() => onEdit?.(task)}>
              <Icon name="square-pen" size={12} />
              编辑
            </button>
          ) : null}
          {canArchive ? (
            <button type="button" data-testid={`archive-${task.public_id}`} title="归档（移入归档区）" onClick={() => onArchive?.(task)}>
              <Icon name="archive" size={12} />
              归档
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}