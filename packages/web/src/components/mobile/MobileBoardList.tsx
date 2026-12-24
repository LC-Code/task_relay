import { useMemo, useState, type ReactElement } from 'react';
import { isTerminal, laneOf, type KanbanLane } from '@taskrelay/shared';
import { LANE_LABELS, LANE_ORDER, STATUS_LABELS } from '../../constants';
import { formatRelativeTime, taskTimeInfo } from '../../format';
import { navigate } from '../../router';
import type { Task } from '../../api/types';

export interface MobileBoardListProps {
  /** 已按项目过滤的显示层任务集（与 PC 看板同源） */
  tasks: Task[];
}

/** 状态筛选槽位：全部 + 各泳道 */
type LaneFilter = KanbanLane | 'all';

/**
 * 移动端任务列表（设计稿①）：状态分段筛选 chips + 纵向任务卡片流。
 * T-69 精简形态：卡片只留 编号 + 标题单行截断 + 状态徽章 + 耗时 + 相对时间（约 3 行文本高度），
 * 摘要正文/项目·Agent meta/回合进度下沉任务详情页（项目已由页头下拉限定）。
 * 耗时口径沿用看板便签（taskTimeInfo）：待认领=未领时长、执行中=已进行、终态=创建→完成。
 */
export function MobileBoardList({ tasks }: MobileBoardListProps): ReactElement {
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
          {visible.map((t) => {
            const time = taskTimeInfo(t, Date.now());
            return (
              <li key={t.public_id}>
                <button type="button" className={`m-task-card status-${t.status}`} data-testid={`m-task-${t.public_id}`} onClick={() => navigate(`#/task/${t.public_id}`)}>
                  <span className="m-task-top">
                    <span className="task-pid">{t.public_id}</span>
                    <span className="m-task-title">{t.title}</span>
                    <span className={`status-badge status-${t.status}`}>{STATUS_LABELS[t.status]}</span>
                  </span>
                  <span className="m-task-meta hint" data-testid={`m-task-time-${t.public_id}`}>
                    <span title={time.title}>
                      {time.label ? `${time.label} ${time.value}` : time.value}
                    </span>
                    <span className="m-task-reltime">{formatRelativeTime(milestoneOf(t))}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** 相对时间基准：终态=完成时刻、执行中/待确认=开始时刻（缺失回退创建时刻）、待认领=创建时刻 */
function milestoneOf(t: Task): string {
  if (isTerminal(t.status)) return t.finished_at ?? t.created_at;
  if (t.status !== 'pending') return t.started_at ?? t.created_at;
  return t.created_at;
}
