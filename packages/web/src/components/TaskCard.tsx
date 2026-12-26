import { Fragment, type CSSProperties, type ReactElement } from 'react';
import { Icon } from './Icon';
import { EntityAvatar } from './EntityAvatar';
import { canCancel, isTerminal } from '@taskrelay/shared';
import { taskTimeInfo } from '../format';
import type { Task } from '../api/types';

export interface TaskCardProps {
  task: Task;
  /** 所属项目名（BoardPage 从项目列表派生注入）：null → 「未归类」 */
  projectName?: string | null;
  /** 所属项目色（项目 color 字段，与看板分组头同源）：未归类（projectName=null）不渲染头像 */
  projectColor?: string | null;
  agentName?: string | null;
  now?: number;
  /** 接续链·根→当前（含当前）的 public 编号序列（BoardPage 从在板列表派生注入）；悬空引用时仅含当前 */
  chainPath?: string[] | null;
  /** 接续链·直接下级任务（followup_of 指向本任务的）：追加到链尾（分支以「、」并列） */
  childTasks?: Task[];
  /** 便签动作（BoardPage 注入）：待认领任务显示「编辑」；终止态未归档任务显示「归档」；CSS 悬停浮现 */
  onEdit?: (task: Task) => void;
  onArchive?: (task: Task) => void;
  /** 取消动作（§9 看板取消并回滚入口）：可取消集合状态显示「取消」→ 确认框（running/waiting_confirm 附回滚复选框） */
  onCancel?: (task: Task) => void;
  /** 重新排队动作（T-β cancelled 重新排队）：cancelled 未归档任务显示「重新排队」→ 回待认领泳道重新派发 */
  onRequeue?: (task: Task) => void;
}

/** 便利贴确定旋转角（id 哈希 → 微小倾角，墙贴质感） */
const ROTATIONS = [-2.5, -1.5, -0.5, 0.5, 1.5, 2.5];
function rotOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return ROTATIONS[h % ROTATIONS.length] ?? 0;
}

/**
 * 看板便利贴：每任务一张贴于阶段泳道（颜色=优先级，微倾角，悬停扶正；优先级不再上卡面）。
 * 结构：整卡链接层（导航详情）= 编号头 + 标题 + 项目行 + Agent 行 + 接续链行 + 标记/时间行；
 * 底部动作行（编辑=待认领 / 归档=终止态未归档 / 重新排队=cancelled 未归档）与 Hub 端点守卫一致，
 * 默认隐藏、悬停便签浮现。
 * 接续链（T-46）：「接续链 T-根 → … → T-本 → T-下级」单行描述上下级谱系（当前加粗下划线，
 * 分支下级以「、」并列）；无任何谱系时不渲染该行。
 * 时间口径（T-46）：待认领=未认领时长、终态=创建→完成耗时、进行中=已进行时长；
 * 显示于便签左下角（钟表图标 + 时间，悬浮 CSS 气泡提示口径含义，T-46 补充）。
 */
export function TaskCard({
  task,
  projectName,
  projectColor,
  agentName,
  now,
  chainPath,
  childTasks,
  onEdit,
  onArchive,
  onCancel,
  onRequeue,
}: TaskCardProps): ReactElement {
  const chained = task.followup_of != null || task.parent_source != null;
  const kids = childTasks ?? [];
  const canEdit = onEdit !== undefined && task.status === 'pending';
  const canArchive = onArchive !== undefined && isTerminal(task.status) && task.archived_at === null;
  const canCancelAction = onCancel !== undefined && canCancel(task.status);
  const canRequeueAction = onRequeue !== undefined && task.status === 'cancelled' && task.archived_at === null;
  const time = taskTimeInfo(task, now ?? Date.now());
  const chainNodes = chainPath && chainPath.length > 0 ? chainPath : [task.public_id];
  const showChain = chainNodes.length > 1 || kids.length > 0 || chained;
  const chainText = `${chainNodes.join(' → ')}${kids.length > 0 ? ` → ${kids.map((k) => k.public_id).join('、')}` : ''}`;
  return (
    <div
      className={`task-note note-p-${task.priority}`}
      style={{ '--rot': `${rotOf(task.public_id)}deg` } as CSSProperties}
      data-testid={`task-${task.public_id}`}
    >
      <a className="task-note-body" href={`#/task/${task.public_id}`}>
        <div className="task-card-head">
          <span className="task-pid">{task.public_id}</span>
        </div>
        <div className="task-title">{task.title}</div>
        <div className="task-line" data-testid="card-project" title={`所属项目：${projectName ?? '未归类'}`}>
          <span className="task-line-key">项目</span>
          {projectName ? (
            <EntityAvatar name={projectName} color={projectColor} testId="card-project-avatar" className="task-line-avatar" />
          ) : null}
          <span className="task-line-val">{projectName ?? '未归类'}</span>
        </div>
        <div className="task-line" data-testid="card-agent" title={`所属 Agent：${agentName ?? '未指派'}`}>
          <span className="task-line-key">Agent</span>
          {agentName ? <EntityAvatar name={agentName} testId="card-agent-avatar" className="task-line-avatar" /> : null}
          <span className="task-line-val">{agentName ?? '未指派'}</span>
        </div>
        {showChain ? (
          <div className="task-chainline" data-testid="followup-chain" title={`接续链：${chainText}（当前 ${task.public_id}）`}>
            接续链{' '}
            {chainNodes.map((id, idx) => (
              <Fragment key={id}>
                {idx > 0 ? ' → ' : ''}
                <span className={idx === chainNodes.length - 1 ? 'chainline-node chainline-current' : 'chainline-node'}>{id}</span>
              </Fragment>
            ))}
            {kids.length > 0 ? (
              <span className="chainline-kids" title={kids.map((c) => `下级：${c.public_id} ${c.title}`).join('\n')}>
                {' → '}
                {kids.map((c) => c.public_id).join('、')}
              </span>
            ) : null}
          </div>
        ) : null}
        <div className="task-meta">
          <span className="task-time" data-testid="card-time" data-tip={time.title}>
            <Icon name="clock" size={11} />
            {time.label ? `${time.label} ${time.value}` : time.value}
          </span>
          {task.auto_commit_push === 1 ? (
            <span className="mark" data-testid="autocommit-mark" title="自动提交推送">
              自动提交
            </span>
          ) : null}
        </div>
      </a>
      {canEdit || canArchive || canCancelAction || canRequeueAction ? (
        <div className="task-note-actions">
          {canEdit ? (
            <button type="button" data-testid={`edit-${task.public_id}`} title="编辑任务" onClick={() => onEdit?.(task)}>
              <Icon name="square-pen" size={12} />
              编辑
            </button>
          ) : null}
          {canCancelAction ? (
            <button
              type="button"
              data-testid={`cancel-${task.public_id}`}
              title="取消任务（执行中/待确认可附回滚更改）"
              onClick={() => onCancel?.(task)}
            >
              <Icon name="ban" size={12} />
              取消
            </button>
          ) : null}
          {canRequeueAction ? (
            <button
              type="button"
              data-testid={`requeue-${task.public_id}`}
              title="重新排队（回待认领泳道重新派发）"
              onClick={() => onRequeue?.(task)}
            >
              <Icon name="rotate-ccw" size={12} />
              重新排队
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