import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { laneOf, type TaskStatus } from '@taskrelay/shared';
import { ApiError } from '../api/client';
import { LANE_LABELS, LANE_ORDER } from '../constants';
import { navigate } from '../router';
import { useAuth } from '../state/auth';
import { NewTaskDialog } from '../components/NewTaskDialog';
import { TaskCard } from '../components/TaskCard';
import { useWsStore } from '../ws/context';
import type { Agent, Project, Task, UserPushFrame } from '../api/types';

/** WS task.created 帧只带 TaskSummary → 补全卡片渲染所需缺省字段 */
function frameTaskToTask(partial: { id: number; public_id: string; title: string; status: TaskStatus }): Task {
  return {
    id: partial.id,
    public_id: partial.public_id,
    user_id: 0,
    project_id: -1,
    agent_id: null,
    schedule_id: null,
    followup_of: null,
    parent_source: null,
    kind: 'task',
    title: partial.title,
    description: null,
    priority: 'medium',
    status: partial.status,
    timeout_s: null,
    max_budget_usd: null,
    auto_commit_push: 0,
    session_id: null,
    result_summary: null,
    error: null,
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
    num_turns: null,
    model_usage_json: null,
    diff_snapshot: null,
    commits_json: null,
    archived_at: null,
    starred_at: null,
    created_at: new Date().toISOString(),
    assigned_at: null,
    started_at: null,
    finished_at: null,
  };
}

interface OrphanColumnProps {
  tasks: Task[];
  agentNameOf: (agentId: number | null) => string | null;
}

/** 未归类列：project_id 不属于当前项目列表的任务（如 WS task.created 乐观入板、项目已删） */
function OrphanColumn({ tasks, agentNameOf }: OrphanColumnProps): ReactElement | null {
  if (tasks.length === 0) return null;
  return (
    <section className="board-project board-orphan" data-testid="project-orphan">
      <h2>未归类</h2>
      {LANE_ORDER.map((lane) => {
        const laneTasks = tasks.filter((t) => laneOf(t.status) === lane);
        if (laneTasks.length === 0) return null;
        return (
          <div key={lane} className="board-lane" data-testid={`orphan-lane-${lane}`}>
            <h3>{LANE_LABELS[lane]}</h3>
            {laneTasks.map((t) => (
              <TaskCard key={t.public_id} task={t} agentName={agentNameOf(t.agent_id)} />
            ))}
          </div>
        );
      })}
    </section>
  );
}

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
            prev && !prev.some((t) => t.public_id === f.task.public_id) ? [...prev, frameTaskToTask(f.task)] : prev,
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
        <div className="board-grid">
          {projects.map((p) => (
            <section key={p.id} className="board-project" data-testid={`project-${p.id}`}>
              <h2>
                <span className="color-dot" style={{ background: p.color }} aria-hidden />
                {p.name}
              </h2>
              {LANE_ORDER.map((lane) => {
                const laneTasks = tasks.filter((t) => t.project_id === p.id && laneOf(t.status) === lane);
                return (
                  <div key={lane} className="board-lane" data-testid={`lane-${lane}`}>
                    <h3>{LANE_LABELS[lane]}</h3>
                    {laneTasks.map((t) => (
                      <TaskCard key={t.public_id} task={t} agentName={agentName(t.agent_id)} />
                    ))}
                  </div>
                );
              })}
            </section>
          ))}
          <OrphanColumn tasks={tasks.filter((t) => !projects.some((p) => p.id === t.project_id))} agentNameOf={agentName} />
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