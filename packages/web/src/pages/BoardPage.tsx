import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { laneOf } from '@taskrelay/shared';
import { ApiError } from '../api/client';
import { LANE_LABELS, LANE_ORDER } from '../constants';
import { navigate } from '../router';
import { useAuth } from '../state/auth';
import { NewTaskDialog } from '../components/NewTaskDialog';
import { TaskCard } from '../components/TaskCard';
import { useWsStore } from '../ws/context';
import type { Agent, Project, Task, UserPushFrame } from '../api/types';

/**
 * 看板：项目列 × 状态泳道（shared KANBAN_LANES 单一事实源）。
 * WS 实时：task.created 入板、task.status 换道、重连后 REST 全量校准。
 */
export function BoardPage(): ReactElement {
  const { client } = useAuth();
  const store = useWsStore();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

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
          setAgents((prev) =>
            prev.map((a) => (String(a.id) === f.agent_id ? { ...a, status: f.status, last_seen_at: f.last_seen_at } : a)),
          );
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

  return (
    <div className="board-page" data-testid="board">
      <header className="board-header">
        <h1>看板</h1>
        <button type="button" data-testid="new-task-button" onClick={() => setDialogOpen(true)}>
          新建任务
        </button>
      </header>
      {error ? (
        <p role="alert" className="form-error">
          看板加载失败：{error}
        </p>
      ) : null}
      {projects === null || tasks === null ? (
        <p className="hint">加载中…</p>
      ) : projects.length === 0 ? (
        <p className="empty">暂无项目，请先到「项目」页创建。</p>
      ) : (
        <div className="board-wall">
          {LANE_ORDER.map((lane) => {
            const laneTasks = tasks.filter((t) => laneOf(t.status) === lane);
            const groups: Array<{ key: string; label: string; color: string; ts: typeof laneTasks }> = [];
            for (const p of projects) {
              const ts = laneTasks.filter((t) => t.project_id === p.id);
              if (ts.length > 0) groups.push({ key: `p${p.id}`, label: p.name, color: p.color, ts });
            }
            const orphans = laneTasks.filter((t) => !projects.some((p) => p.id === t.project_id));
            if (orphans.length > 0) groups.push({ key: 'orphan', label: '未归类', color: '#64748b', ts: orphans });
            return (
              <section key={lane} className="board-lane-col" data-testid={`lane-${lane}`}>
                <h3>
                  {LANE_LABELS[lane]}
                  <span className="lane-count" data-testid={`lane-count-${lane}`}>
                    {laneTasks.length}
                  </span>
                </h3>
                {laneTasks.length === 0 ? <p className="hint lane-empty">暂无任务</p> : null}
                {groups.map((g) => (
                  <div key={g.key} className="board-project-group" data-testid={`board-group-${g.key}`}>
                    <span className="group-label">
                      <span className="color-dot" style={{ background: g.color }} aria-hidden />
                      {g.label}
                    </span>
                    {g.ts.map((t) => (
                      <TaskCard key={t.public_id} task={t} agentName={agentName(t.agent_id)} />
                    ))}
                  </div>
                ))}
              </section>
            );
          })}
        </div>
      )}
      {dialogOpen && projects ? (
        <NewTaskDialog
          projects={projects}
          client={client}
          onClose={() => setDialogOpen(false)}
          onCreated={(publicId) => {
            setDialogOpen(false);
            navigate(`#/task/${publicId}`);
          }}
        />
      ) : null}
    </div>
  );
}