import { useMemo, useState, type ReactElement } from 'react';
import { laneOf, type KanbanLane } from '@taskrelay/shared';
import { LANE_LABELS, LANE_ORDER, STATUS_LABELS } from '../../constants';
import { navigate } from '../../router';
import type { Agent, Project, Task } from '../../api/types';

export interface MobileBoardListProps {
  /** 已按项目过滤的显示层任务集（与 PC 看板同源） */
  tasks: Task[];
  projects: Project[];
  agents: Agent[];
}

/** 状态筛选槽位：全部 + 各泳道 */
type LaneFilter = KanbanLane | 'all';

/**
 * 移动端任务列表（设计稿①）：状态分段筛选 chips + 纵向任务卡片流。
 * PC 的便利贴墙信息密度为大屏设计，移动端以列表承载；点击卡片进任务详情（全对话流）。
 */
export function MobileBoardList({ tasks, projects, agents }: MobileBoardListProps): ReactElement {
  const [lane, setLane] = useState<LaneFilter>('all');

  const counts = useMemo(() => {
    const map = new Map<LaneFilter, number>([['all', tasks.length]]);
    for (const t of tasks) {
      const l = laneOf(t.status);
      map.set(l, (map.get(l) ?? 0) + 1);
    }
    return map;
  }, [tasks]);

  const visible = useMemo(() => (lane === 'all' ? tasks : tasks.filter((t) => laneOf(t.status) === lane)), [tasks, lane]);
  const projectName = (projectId: number): string => projects.find((p) => p.id === projectId)?.name ?? `project#${projectId}`;
  const agentName = (agentId: number | null): string | null =>
    agentId === null ? null : (agents.find((a) => a.id === agentId)?.name ?? `agent#${agentId}`);

  return (
    <div className="m-board" data-testid="mobile-board">
      <div className="m-chips" role="tablist" aria-label="状态筛选">
        <button
          type="button"
          role="tab"
          className={lane === 'all' ? 'm-chip active' : 'm-chip'}
          aria-selected={lane === 'all'}
          data-testid="m-chip-all"
          onClick={() => setLane('all')}
        >
          全部 {counts.get('all') ?? 0}
        </button>
        {LANE_ORDER.map((l) => (
          <button
            key={l}
            type="button"
            role="tab"
            className={lane === l ? 'm-chip active' : 'm-chip'}
            aria-selected={lane === l}
            data-testid={`m-chip-${l}`}
            onClick={() => setLane(l)}
          >
            {LANE_LABELS[l]} {counts.get(l) ?? 0}
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <p className="empty">该状态下暂无任务</p>
      ) : (
        <ul className="m-task-list" data-testid="m-task-list">
          {visible.map((t) => (
            <li key={t.public_id}>
              <button type="button" className={`m-task-card status-${t.status}`} data-testid={`m-task-${t.public_id}`} onClick={() => navigate(`#/task/${t.public_id}`)}>
                <span className="m-task-top">
                  <span className="task-pid">{t.public_id}</span>
                  <span className="m-task-title">{t.title}</span>
                  <span className={`status-badge status-${t.status}`}>{STATUS_LABELS[t.status]}</span>
                </span>
                <span className="m-task-meta hint">
                  <span className="project-dot" style={{ background: projects.find((p) => p.id === t.project_id)?.color ?? '#64748b' }} aria-hidden="true" />
                  {projectName(t.project_id)}
                  {agentName(t.agent_id) ? ` · ${agentName(t.agent_id)}` : ''}
                </span>
                <span className="m-task-progress hint">{progressHint(t)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 进度提示行（设计稿：执行中=回合数、待确认=等答复、终态=摘要/原因） */
function progressHint(t: Task): string {
  switch (laneOf(t.status)) {
    case 'pending_claim':
      return '等待 Agent 认领';
    case 'executing':
      return t.num_turns !== null && t.num_turns > 0 ? `执行中 · 第 ${t.num_turns} 回合` : '执行中';
    case 'waiting_confirm':
      return 'Agent 等待你的确认 · 点击处理';
    case 'delivered':
      return t.result_summary ?? '已完成';
    case 'terminated':
      return t.error ? `失败：${t.error.slice(0, 60)}` : '已结束';
    default:
      return '';
  }
}
