import { useMemo, useState, type ReactElement } from 'react';
import type { KanbanLane } from '@taskrelay/shared';
import { LANE_DESC, LANE_LABELS } from '../constants';
import { taskTimeInfo } from '../format';
import { TaskCard } from './TaskCard';
import type { Project, Task } from '../api/types';

/** 长泳道折叠阈值（T-141）：超过该条数默认只展示最近条目，可展开查看全部 */
export const LANE_VISIBLE_LIMIT = 10;

export interface BoardLaneRowProps {
  lane: KanbanLane;
  /** 该泳道任务（BoardPage 按项目过滤投影后传入，顺序不限，组件内按最近排序） */
  laneTasks: Task[];
  /** 项目列表（分组 wrapper 归属判定用；悬空 project_id 归入未归类 wrapper） */
  projects: Project[];
  agentNameOf: (agentId: number | null) => string | null;
  chainPathOf: (task: Task) => string[];
  /** 接续链·父内部 id → 直接下级列表（卡面链尾追加分支用） */
  childrenByParent: Map<number, Task[] | undefined>;
  now?: number;
  onEdit: (task: Task) => void;
  onArchive: (task: Task) => void;
  onCancel: (task: Task) => void;
  onRequeue: (task: Task) => void;
  /** 一键归档全部（T-142，仅交付泳道传入）：提供且泳道非空时状态卡底部渲染按钮 */
  onArchiveAll?: (tasks: Task[]) => void;
  /** 批量归档进行中（T-142）：按钮禁用并显示「归档中…」 */
  archiveAllBusy?: boolean;
}

/**
 * 看板状态行（T-141 布局重构）：一行 = 左侧状态泳道卡片 + 右方悬浮任务标签行。
 * 状态卡片 = 状态名 + 计数徽章 + 副行辅助信息（折叠提示 / 最老任务时间口径）+ 泳道说明（T-40 纪律）；
 * 标签行 = 暗色玻璃任务标签 flex wrap 悬浮排布（无行级背景板）。
 * 长泳道默认折叠：按内部 id 降序（最近创建优先）只展示前 LANE_VISIBLE_LIMIT 条，
 * 虚线展开卡入口查看全部（展开后提供收起入口）。
 * 项目分组 wrapper（board-group-{key}）保留 DOM 契约（第三方泳道审计钉死包含关系），
 * 但视觉零样式（display:contents）——标签直接参与行内 flex 流，无分类板包裹。
 */
export function BoardLaneRow({
  lane,
  laneTasks,
  projects,
  agentNameOf,
  chainPathOf,
  childrenByParent,
  now,
  onEdit,
  onArchive,
  onCancel,
  onRequeue,
  onArchiveAll,
  archiveAllBusy = false,
}: BoardLaneRowProps): ReactElement {
  /** 展开态（每行独立；收起后重置回最近 N 条） */
  const [expanded, setExpanded] = useState(false);

  /** 最近优先：内部 id 降序（自增主键，等价创建顺序） */
  const sorted = useMemo(() => [...laneTasks].sort((a, b) => b.id - a.id), [laneTasks]);
  const collapsible = sorted.length > LANE_VISIBLE_LIMIT;
  const visible = collapsible && !expanded ? sorted.slice(0, LANE_VISIBLE_LIMIT) : sorted;
  const hidden = sorted.length - visible.length;

  /** 项目分组 wrapper（仅逻辑归属：key = p{id} / orphan） */
  const groups = useMemo(() => {
    const out: Array<{ key: string; ts: Task[] }> = [];
    for (const p of projects) {
      const ts = visible.filter((t) => t.project_id === p.id);
      if (ts.length > 0) out.push({ key: `p${p.id}`, ts });
    }
    const orphans = visible.filter((t) => !projects.some((p) => p.id === t.project_id));
    if (orphans.length > 0) out.push({ key: 'orphan', ts: orphans });
    return out;
  }, [visible, projects]);

  /** 副行辅助信息：空泳道无副行；折叠中=折叠提示；展开=全量提示；否则=最老任务时间口径 */
  const subText = (() => {
    if (sorted.length === 0) return null;
    if (collapsible && !expanded) return `默认显示 ${LANE_VISIBLE_LIMIT} 条`;
    if (collapsible) return `全部 ${sorted.length} 条`;
    const oldest = sorted[sorted.length - 1];
    const time = taskTimeInfo(oldest, now ?? Date.now());
    return time.label ? `${time.label} ${time.value}` : time.value;
  })();

  return (
    <section className="board-lane-row" data-testid={`lane-${lane}`}>
      <div className="board-lane-card">
        <h3>
          {LANE_LABELS[lane]}
          <span className="lane-count" data-testid={`lane-count-${lane}`}>
            {sorted.length}
          </span>
        </h3>
        {subText ? <p className="lane-sub">{subText}</p> : null}
        {/* 泳道说明（T-40 纪律）：状态卡内两行截断小字 */}
        <p className="field-hint lane-desc">{LANE_DESC[lane]}</p>
        {/* 一键归档全部（T-142）：仅交付泳道（BoardPage 传入 onArchiveAll）；空泳道隐藏，
            归档可逆（归档区可解档找回）故无二次确认；进行中禁用防重复触发 */}
        {onArchiveAll && sorted.length > 0 ? (
          <button
            type="button"
            className="lane-archive-all"
            data-testid={`lane-archive-all-${lane}`}
            disabled={archiveAllBusy}
            onClick={() => onArchiveAll(sorted)}
          >
            {archiveAllBusy ? '归档中…' : `一键归档全部（${sorted.length}）`}
          </button>
        ) : null}
      </div>
      <div className="board-lane-tags">
        {sorted.length === 0 ? <p className="hint lane-empty">暂无任务</p> : null}
        {groups.map((g) => (
          <div key={g.key} className="board-project-group" data-testid={`board-group-${g.key}`}>
            {g.ts.map((t) => (
              <TaskCard
                key={t.public_id}
                task={t}
                agentName={agentNameOf(t.agent_id)}
                chainPath={chainPathOf(t)}
                childTasks={childrenByParent.get(t.id)}
                onEdit={onEdit}
                onArchive={onArchive}
                onCancel={onCancel}
                onRequeue={onRequeue}
              />
            ))}
          </div>
        ))}
        {collapsible && !expanded ? (
          <button type="button" className="board-more-card" data-testid={`board-more-${lane}`} onClick={() => setExpanded(true)}>
            +{hidden} 展开
          </button>
        ) : null}
        {collapsible && expanded ? (
          <button type="button" className="board-more-card" data-testid={`board-less-${lane}`} onClick={() => setExpanded(false)}>
            收起
          </button>
        ) : null}
      </div>
    </section>
  );
}