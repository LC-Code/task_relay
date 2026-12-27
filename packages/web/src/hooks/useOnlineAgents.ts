import { useEffect, useState } from 'react';
import type { ApiClient } from '../api/client';
import type { Agent } from '../api/types';

export interface OnlineAgentsState {
  /** 当前项目在线 Agent 列表（服务端 id 升序；拉取失败/项目未选 = 空列表） */
  agents: Agent[];
  /** 数据源是否就绪（加载完成或失败均置 true；未就绪前选择器不闪隐） */
  loaded: boolean;
}

/**
 * 项目在线 Agent 列表（T-135「指定 Agent」选择器数据源）：GET /api/agents 全量后按
 * 项目 + status=online 客户端过滤（与 Agents 页同源，无新增端点）。
 * 失败静默空列表——选择器隐藏 = 系统自选语义（非关键路径，不弹错）；projectId 空串/null 不拉取。
 * 调用方派生选择器显隐：多在线 → 显示选择器；单在线 → 自动绑定隐藏；零在线 → 隐藏（系统自选）。
 */
export function useOnlineAgents(api: ApiClient, projectId: string | null): OnlineAgentsState {
  const [state, setState] = useState<OnlineAgentsState>({ agents: [], loaded: false });
  useEffect(() => {
    if (projectId === null || projectId === '') {
      setState({ agents: [], loaded: false });
      return;
    }
    let alive = true;
    setState({ agents: [], loaded: false });
    api
      .listAgents()
      .then((list) => {
        if (!alive) return;
        setState({
          agents: list.filter((a) => a.project_id === Number(projectId) && a.status === 'online'),
          loaded: true,
        });
      })
      .catch(() => {
        if (alive) setState({ agents: [], loaded: true });
      });
    return () => {
      alive = false;
    };
  }, [api, projectId]);
  return state;
}