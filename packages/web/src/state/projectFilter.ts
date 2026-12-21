import { useCallback, useEffect, useState } from 'react';
import type { Project } from '../api/types';
import { useAuth } from './auth';

export interface ProjectFilterState {
  /** 用户所属项目列表（hub GET /api/projects 已按属主过滤）；null = 加载中/未认证 */
  projects: Project[] | null;
  /** 当前选中的项目过滤；null = 全部项目 */
  selectedId: number | null;
  /** 切换选中项目（null = 全部） */
  selectProject(id: number | null): void;
  /** 重拉项目列表（项目页增删改后调用，保持侧栏项目区同步） */
  refresh(): void;
}

/**
 * 侧栏中部项目过滤区的全局状态（T-39）：项目列表拉取 + 看板/归档页项目过滤选择。
 * Shell 单点持有，经 props 下发 SideNav / BoardPage / ArchivePage / ProjectsPage。
 */
export function useProjectFilter(): ProjectFilterState {
  const { status, client } = useAuth();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (status !== 'authed') {
      setProjects(null);
      setSelectedId(null);
      return;
    }
    let cancelled = false;
    client
      .listProjects()
      .then((list) => {
        if (!cancelled) setProjects(list);
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, [status, client, nonce]);

  // 选中项目被他端删除/失效 → 回落「全部」，避免过滤出空集误导
  useEffect(() => {
    if (projects !== null && selectedId !== null && !projects.some((p) => p.id === selectedId)) {
      setSelectedId(null);
    }
  }, [projects, selectedId]);

  const selectProject = useCallback((id: number | null): void => setSelectedId(id), []);
  const refresh = useCallback((): void => setNonce((n) => n + 1), []);

  return { projects, selectedId, selectProject, refresh };
}