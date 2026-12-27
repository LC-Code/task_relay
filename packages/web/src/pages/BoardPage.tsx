import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { laneOf } from '@taskrelay/shared';
import { ApiError } from '../api/client';
import { BoardLaneRow } from '../components/BoardLaneRow';
import { cacheKeys } from '../cache/keys';
import { LANE_ORDER } from '../constants';
import { navigate } from '../router';
import { useAuth } from '../state/auth';
import { useCachedState } from '../hooks/useCachedState';
import { useIsMobile } from '../hooks/useIsMobile';
import { CancelTaskDialog } from '../components/CancelTaskDialog';
import { EditTaskDialog } from '../components/EditTaskDialog';
import { NewTaskDialog } from '../components/NewTaskDialog';
import { Skeleton } from '../components/Skeleton';
import { MobileBoardList } from '../components/mobile/MobileBoardList';
import { useWsStore } from '../ws/context';
import type { Agent, Project, Task, UserPushFrame } from '../api/types';

/** 一键归档并发上限（T-142）：限并发循环调用 POST /api/tasks/:id/archive，避免瞬时打满后端 */
const ARCHIVE_ALL_CONCURRENCY = 5;

export interface BoardPageProps {
  /** 侧栏中部项目过滤（T-39）：非 null → 看板仅显示该项目任务 */
  selectedProjectId?: number | null;
  /** 项目过滤选择回调（移动端顶栏原生 select 用；PC 由侧栏持有） */
  onSelectProject?: (id: number | null) => void;
}

/**
 * 看板：状态行列表（shared KANBAN_LANES 单一事实源；T-141 布局重构=左状态卡 + 右悬浮标签行，
 * 行渲染细节见 BoardLaneRow）。
 * WS 实时：task.created 入板、task.status 换道、重连后 REST 全量校准。
 * 项目过滤为客户端投影：WS 增量仍入全量列表，显示层按 selectedProjectId 收敛。
 */
export function BoardPage({ selectedProjectId = null, onSelectProject }: BoardPageProps): ReactElement {
  const { client } = useAuth();
  const store = useWsStore();
  const isMobile = useIsMobile();
  // T-117 查询缓存：二次进入命中即渲染旧数据（load() 后台静默重取就地更新），首访骨架屏
  const [projects, setProjects] = useCachedState<Project[] | null>(cacheKeys.projects, null);
  const [agentsRaw, setAgents] = useCachedState<Agent[] | null>(cacheKeys.agents, null);
  const agents = agentsRaw ?? [];
  const [tasks, setTasks] = useCachedState<Task[] | null>(cacheKeys.boardTasks, null);
  const [error, setError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  /** 便签动作错误（归档/编辑失败）：与加载错误分横幅展示 */
  const [actionError, setActionError] = useState<string | null>(null);
  /** 一键归档批量进行中（T-142）：交付泳道按钮禁用并显示「归档中…」 */
  const [archivingAll, setArchivingAll] = useState(false);
  /** 正在编辑的任务（null = 关闭编辑对话框） */
  const [editing, setEditing] = useState<Task | null>(null);
  /** 取消确认框目标（null = 关闭；§9 取消并回滚入口） */
  const [cancelTarget, setCancelTarget] = useState<Task | null>(null);

  const load = useCallback(() => {
    Promise.all([client.listProjects(), client.listAgents(), client.listTasks()])
      .then(([p, a, t]) => {
        setProjects(p);
        setAgents(a);
        setTasks(t);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.code : 'load_failed');
      });
  }, [client]);

  useEffect(() => {
    load();
  }, [load]);

  // WS 实时 + 重连校准
  useEffect(() => {
    if (!store) return;
    const offFrame = store.onFrame((frame) => {
      const f = frame as UserPushFrame;
      switch (f.type) {
        case 'task.created':
          setTasks((prev) =>
            prev && !prev.some((t) => t.public_id === f.task.public_id) ? [...prev, f.task] : prev,
          );
          break;
        case 'task.status':
          setTasks((prev) => prev?.map((t) => (t.public_id === f.task_id ? { ...t, status: f.status } : t)) ?? prev);
          break;
        case 'agent.status':
          setAgents((prev) => prev?.map((a) => (String(a.id) === f.agent_id ? { ...a, status: f.status, last_seen_at: f.last_seen_at } : a)) ?? prev);
          break;
        case 'schedule.fired':
          // 调度建任务已有 task.created 推送；此处无需额外动作
          break;
        default:
          break;
      }
    });
    const offReconnect = store.onReconnect(load);
    return () => {
      offFrame();
      offReconnect();
    };
  }, [store, load]);

  const agentName = (agentId: number | null): string | null =>
    agentId === null ? null : (agents.find((a) => a.id === agentId)?.name ?? `agent#${agentId}`);

  /** 项目过滤投影：显示层任务集（泳道计数/分组/空态均以此为准） */
  const visibleTasks = useMemo(
    () => (tasks ?? []).filter((t) => selectedProjectId === null || t.project_id === selectedProjectId),
    [tasks, selectedProjectId],
  );

  /** 过滤生效时对话框项目集收敛为选中项目（新建默认落可见项目） */
  const dialogProjects = useMemo(
    () => (projects === null ? null : selectedProjectId === null ? projects : projects.filter((p) => p.id === selectedProjectId)),
    [projects, selectedProjectId],
  );

  /**
   * 接续链索引（从在板列表派生，免 Hub 协议改动）：内部 id → 任务行（祖先回溯用）、
   * 父内部 id → 直接下级列表（链尾下级用）。WS 增量帧（task.created）入 state 后自动重算；
   * 行数据可能缺 followup_of（部分帧）→ `?? null` 容错；悬空/跨项目引用解析不到 → 链仅含当前。
   */
  const chainIndex = useMemo(() => {
    const list = tasks ?? [];
    const taskById = new Map<number, Task>();
    const childrenByParentId = new Map<number, Task[]>();
    for (const t of list) {
      taskById.set(t.id, t);
      const parentId = t.followup_of ?? null;
      if (parentId !== null) {
        const sibs = childrenByParentId.get(parentId);
        if (sibs) sibs.push(t);
        else childrenByParentId.set(parentId, [t]);
      }
    }
    for (const sibs of childrenByParentId.values()) sibs.sort((a, b) => a.id - b.id);
    return { taskById, childrenByParentId };
  }, [tasks]);

  /** 接续链·根→当前编号序列（含当前）：沿 followup_of 回溯上溯，环引用/悬空即止 */
  const chainPathOf = useCallback(
    (t: Task): string[] => {
      const path: string[] = [t.public_id];
      const seen = new Set<number>([t.id]);
      let cur: Task | undefined = t;
      while (cur?.followup_of != null) {
        const parent = chainIndex.taskById.get(cur.followup_of);
        if (!parent || seen.has(parent.id)) break;
        seen.add(parent.id);
        path.unshift(parent.public_id);
        cur = parent;
      }
      return path;
    },
    [chainIndex],
  );

  /** 归档便签任务：成功后脱板（看板列表缺省排除归档 = 归档区语义）；already_archived 幂等同效 */
  const handleArchive = useCallback(
    async (task: Task): Promise<void> => {
      setActionError(null);
      try {
        await client.archiveTask(task.public_id);
        setTasks((prev) => prev?.filter((t) => t.public_id !== task.public_id) ?? prev);
      } catch (err) {
        const code = err instanceof ApiError ? err.code : 'request_failed';
        if (code === 'already_archived') {
          setTasks((prev) => prev?.filter((t) => t.public_id !== task.public_id) ?? prev);
        } else {
          setActionError(
            code === 'not_terminal' ? '仅已完成/失败/已取消的任务可归档' : code === 'not_found' ? '任务不存在' : code,
          );
        }
      }
    },
    [client],
  );

  /**
   * 交付泳道一键归档全部（T-142）：复用 POST /api/tasks/:id/archive（幂等），限并发循环调用；
   * 成功（含 already_archived 幂等同效）即时脱板；部分失败 → 错误横幅「已归档 X 条，失败 Y 条」，
   * 成功部分照常脱板；归档可逆（归档区可解档找回）故无二次确认。
   */
  const handleArchiveAll = useCallback(
    async (laneTasks: Task[]): Promise<void> => {
      if (laneTasks.length === 0) return;
      setActionError(null);
      setArchivingAll(true);
      let ok = 0;
      let failed = 0;
      const queue = [...laneTasks];
      const worker = async (): Promise<void> => {
        for (;;) {
          const t = queue.shift();
          if (!t) return;
          try {
            await client.archiveTask(t.public_id);
            ok += 1;
            setTasks((prev) => prev?.filter((x) => x.public_id !== t.public_id) ?? prev);
          } catch (err) {
            const code = err instanceof ApiError ? err.code : 'request_failed';
            if (code === 'already_archived') {
              // 幂等同效：他端已归档视为成功，同样脱板
              ok += 1;
              setTasks((prev) => prev?.filter((x) => x.public_id !== t.public_id) ?? prev);
            } else {
              failed += 1;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(ARCHIVE_ALL_CONCURRENCY, queue.length) }, () => worker()));
      setArchivingAll(false);
      if (failed > 0) setActionError(`已归档 ${ok} 条，失败 ${failed} 条`);
    },
    [client],
  );

  /** 编辑保存：原地替换任务行（不整板重拉） */
  const handleSaved = useCallback((saved: Task): void => {
    setTasks((prev) => prev?.map((t) => (t.public_id === saved.public_id ? saved : t)) ?? prev);
    setEditing(null);
  }, []);

  /** 重新排队（cancelled 未归档）：成功后本地状态置 pending 回待认领泳道
   *  （WS task.status 帧亦会驱动，双保险）；bad_transition → 中文指引 */
  const handleRequeue = useCallback(
    async (task: Task): Promise<void> => {
      setActionError(null);
      try {
        await client.requeueTask(task.public_id);
        setTasks((prev) => prev?.map((t) => (t.public_id === task.public_id ? { ...t, status: 'pending' as const } : t)) ?? prev);
      } catch (err) {
        const code = err instanceof ApiError ? err.code : 'request_failed';
        setActionError(code === 'bad_transition' ? '当前状态不可重新排队' : code);
      }
    },
    [client],
  );

  /** 取消确认（§9 取消并回滚）：成功后状态换道（cancelled 泳道）；WS task.status 帧亦会驱动，双保险 */
  const handleCancelConfirm = useCallback(
    async (task: Task, rollback: boolean): Promise<void> => {
      setActionError(null);
      try {
        await client.cancelTask(task.public_id, rollback ? { rollback: true } : undefined);
        setCancelTarget(null);
        setTasks((prev) => prev?.map((t) => (t.public_id === task.public_id ? { ...t, status: 'cancelled' as const } : t)) ?? prev);
      } catch (err) {
        const code = err instanceof ApiError ? err.code : 'request_failed';
        setActionError(code === 'rollback_unsupported' ? 'Agent 版本过旧，不支持回滚（升级后可用）' : code === 'not_cancellable' ? '当前状态不可取消' : code);
      }
    },
    [client],
  );

  return (
    <div className="board-page page" data-testid="board">
      <header className="board-header">
        <h1>{isMobile ? '任务' : '看板'}</h1>
        {isMobile ? (
          <select
            className="m-project-select"
            data-testid="board-project-select"
            aria-label="项目筛选"
            value={selectedProjectId ?? ''}
            onChange={(e) => onSelectProject?.(e.target.value === '' ? null : Number(e.target.value))}
          >
            <option value="">全部项目</option>
            {(projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : (
          <>
            {selectedProjectId !== null && projects ? (
              <span className="hint board-filter-chip" data-testid="board-project-filter">
                项目：{projects.find((p) => p.id === selectedProjectId)?.name ?? `project#${selectedProjectId}`}
              </span>
            ) : null}
            <button type="button" data-testid="new-task-button" onClick={() => setDialogOpen(true)}>
              <Icon name="plus" />
              新建任务
            </button>
          </>
        )}
        {/* 页面级模块说明（T-40）：看板结构与数据读法，帮陌生用户上手（T-69 移动端不再展示）；
            T-123 收进标题栏横条固定不随内容滚走 */}
        {isMobile ? null : (
          <p className="page-desc" data-testid="board-page-desc">
            看板按任务生命周期组织：每行是一个状态——左侧状态泳道卡片（状态名 + 计数 + 辅助信息），
            右方为对应任务标签悬浮排布（最近优先）；暗色玻璃标签左缘色条代表优先级，接续链谱系标于卡面，
            时间口径：待认领=未认领时长、终态=创建→完成耗时。泳道超过 10 条默认折叠、可展开查看全部；
            悬停标签浮现编辑/归档等动作，点击标签查看任务详情。
          </p>
        )}
      </header>
      <div className="page-body">
      {error ? (
        <p role="alert" className="form-error">
          看板加载失败：{error}
        </p>
      ) : null}
      {actionError ? (
        <p role="alert" className="form-error" data-testid="board-action-error">
          操作失败：{actionError}
        </p>
      ) : null}
      {projects === null || tasks === null ? (
        /* 首次进入无缓存：骨架屏占位（T-117；二次进入缓存命中直接走下方板面渲染） */
        <Skeleton testId="board-skeleton" rows={6} />
      ) : projects.length === 0 ? (
        <p className="empty">暂无项目，请先到「项目」页创建。</p>
      ) : isMobile ? (
        <MobileBoardList tasks={visibleTasks} />
      ) : (
        <div className="board-wall">
          {LANE_ORDER.map((lane) => (
            <BoardLaneRow
              key={lane}
              lane={lane}
              laneTasks={visibleTasks.filter((t) => laneOf(t.status) === lane)}
              projects={projects}
              agentNameOf={agentName}
              chainPathOf={chainPathOf}
              childrenByParent={chainIndex.childrenByParentId}
              onEdit={setEditing}
              onArchive={(task) => void handleArchive(task)}
              onCancel={(task) => setCancelTarget(task)}
              onRequeue={(task) => void handleRequeue(task)}
              /* 一键归档全部仅交付泳道提供（T-142）；laneTasks 已是项目过滤投影 → 只归档选中项目任务 */
              onArchiveAll={lane === 'delivered' ? (ts) => void handleArchiveAll(ts) : undefined}
              archiveAllBusy={lane === 'delivered' ? archivingAll : undefined}
            />
          ))}
        </div>
      )}
      {dialogOpen && dialogProjects ? (
        <NewTaskDialog
          projects={dialogProjects}
          defaultProjectId={selectedProjectId ?? undefined}
          client={client}
          onClose={() => setDialogOpen(false)}
          onCreated={(publicId) => {
            setDialogOpen(false);
            navigate(`#/task/${publicId}`);
          }}
        />
      ) : null}
      {editing && dialogProjects ? (
        <EditTaskDialog task={editing} projects={dialogProjects} client={client} onClose={() => setEditing(null)} onSaved={handleSaved} />
      ) : null}
      {cancelTarget ? (
        <CancelTaskDialog
          task={cancelTarget}
          agents={agents}
          onClose={() => setCancelTarget(null)}
          onConfirm={(rollback) => void handleCancelConfirm(cancelTarget, rollback)}
        />
      ) : null}
      </div>
    </div>
  );
}