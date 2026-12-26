import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { BackButton } from '../components/mobile/BackButton';
import { Skeleton } from '../components/Skeleton';
import { useIsMobile } from '../hooks/useIsMobile';
import { ApiError } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { STATUS_LABELS } from '../constants';
import { formatDateTime } from '../format';
import { useAuth } from '../state/auth';
import { useCachedState } from '../hooks/useCachedState';
import { useWsStore } from '../ws/context';
import type { Project, Task } from '../api/types';

export interface ArchivePageProps {
  /** 侧栏中部项目过滤（T-39）：非 null → 仅显示该项目归档 */
  selectedProjectId?: number | null;
}

/**
 * 归档管理（看板治理）：已归档终态任务列表（GET /api/tasks?archived=true）。
 * 「重新放入看板」= 解档（unarchive 清 archived_at，状态保持原样）——回板后可接续/复核；
 * 详情链接进任务页（接续任务/取消归档同样可用）。
 * 项目过滤为客户端投影（列表与计数同步收敛）。
 */
export function ArchivePage({ selectedProjectId = null }: ArchivePageProps): ReactElement {
  const { client } = useAuth();
  const isMobile = useIsMobile();
  const store = useWsStore();
  // T-117 查询缓存：二次进入命中即渲染旧数据，首访骨架屏
  const [projectsRaw, setProjects] = useCachedState<Project[] | null>(cacheKeys.projects, null);
  const projects = projectsRaw ?? [];
  const [tasks, setTasks] = useCachedState<Task[] | null>(cacheKeys.archivedTasks, null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    Promise.all([client.listProjects(), client.listTasks({ archived: true })])
      .then(([p, t]) => {
        setProjects(p);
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

  // 重连校准：归档状态可能在其他客户端变更（无归档专用 WS 帧，用户推送事件固定 7 个）
  useEffect(() => {
    if (!store) return;
    const offReconnect = store.onReconnect(load);
    return () => {
      offReconnect();
    };
  }, [store, load]);

  const handleUnarchive = async (publicId: string): Promise<void> => {
    try {
      await client.unarchiveTask(publicId);
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'request_failed');
    }
  };

  const projectName = (projectId: number): string => projects.find((p) => p.id === projectId)?.name ?? `project#${projectId}`;

  /** 项目过滤投影：显示层归档列表（计数同步收敛） */
  const visibleTasks = useMemo(
    () => (tasks ?? []).filter((t) => selectedProjectId === null || t.project_id === selectedProjectId),
    [tasks, selectedProjectId],
  );

  return (
    <div className="archive-page page" data-testid="archive-page">
      <header className="board-header">
      {isMobile ? <BackButton fallback="#/more" /> : null}
        <h1>归档</h1>
        {selectedProjectId !== null ? (
          <span className="hint board-filter-chip" data-testid="archive-project-filter">
            项目：{projectName(selectedProjectId)}
          </span>
        ) : null}
        {tasks !== null ? (
          <span className="hint" data-testid="archive-count">
            {visibleTasks.length} 个任务
          </span>
        ) : null}
        {/* 页面级模块说明（T-40）；T-123 收进标题栏横条固定不随内容滚走 */}
        <p className="page-desc" data-testid="archive-page-desc">
          归档区收纳已手动归档的终态任务（已完成/失败/已取消）留档，不再占用看板；「重新放入看板」即按原状态恢复回板，可继续接续或复核。
        </p>
      </header>
      <div className="page-body">
      {error ? (
        <p role="alert" data-testid="archive-error" className="form-error">
          操作失败：{error}
        </p>
      ) : null}
      {tasks === null ? (
        /* 首次进入无缓存：骨架屏占位（T-117） */
        <Skeleton testId="archive-skeleton" rows={5} />
      ) : visibleTasks.length === 0 ? (
        <p className="empty">暂无归档任务</p>
      ) : (
        <ul className="archive-list" data-testid="archive-list">
          {visibleTasks.map((t) => (
            <li key={t.public_id} className="archive-row" data-testid={`archive-row-${t.public_id}`}>
              <a className="task-pid" href={`#/task/${t.public_id}`}>
                {t.public_id}
              </a>
              <span className="archive-title" title={t.title}>
                {t.title}
              </span>
              <span className={`status-badge status-${t.status}`}>{STATUS_LABELS[t.status]}</span>
              <span className="archive-project">{projectName(t.project_id)}</span>
              <span className="archive-time hint">归档于 {t.archived_at ? formatDateTime(t.archived_at) : '—'}</span>
              <button type="button" data-testid="unarchive-button" onClick={() => void handleUnarchive(t.public_id)}>
                <Icon name="archive-restore" />
                重新放入看板
              </button>
            </li>
          ))}
        </ul>
      )}
      </div>
    </div>
  );
}