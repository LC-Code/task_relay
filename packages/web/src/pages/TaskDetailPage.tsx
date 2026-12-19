import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { canCancel, isTerminal, nextStatuses, type TaskStatus } from '@taskrelay/shared';
import { ApiError } from '../api/client';
import { PRIORITY_LABELS, STATUS_LABELS } from '../constants';
import { formatDateTime } from '../format';
import { navigate } from '../router';
import { useAuth } from '../state/auth';
import { ArtifactsGallery } from '../components/ArtifactsGallery';
import { DiffCommitsPanel } from '../components/DiffCommitsPanel';
import { EventsPanel } from '../components/EventsPanel';
import { MessageThread } from '../components/MessageThread';
import { Modal } from '../components/Modal';
import { StatusTimeline } from '../components/StatusTimeline';
import { useWsStore } from '../ws/context';
import { useTaskEvents } from '../ws/useTaskEvents';
import type { Agent, Message, Project, Task, TaskDetail, UserPushFrame } from '../api/types';

function errText(err: unknown): string {
  return err instanceof ApiError ? err.code : 'request_failed';
}

function messageErrorText(code: string): string {
  return code === 'terminal_state' ? '任务已终止，无法发送消息' : code;
}

function actionErrorText(code: string): string {
  switch (code) {
    case 'bad_transition':
      return '当前状态不允许该操作';
    case 'not_found':
      return '任务不存在';
    default:
      return code;
  }
}

export interface TaskDetailPageProps {
  publicId: string;
}

/**
 * 任务详情：消息线程（question 选项答复）+ 实时进度流 + 状态时间线 +
 * 附件画廊 + diff/commits + cancel/requeue/followup + WS 实时刷新/重连校准。
 */
export function TaskDetailPage({ publicId }: TaskDetailPageProps): ReactElement {
  const { client } = useAuth();
  const store = useWsStore();
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [followupOpen, setFollowupOpen] = useState(false);
  const { events, loading: eventsLoading, error: eventsError } = useTaskEvents(publicId, client, store);

  const load = useCallback(() => {
    client
      .getTask(publicId)
      .then((d) => {
        setDetail(d);
        setError(null);
      })
      .catch((err: unknown) => setError(errText(err)));
    client.listAgents().then(setAgents).catch(() => undefined);
    client.listProjects().then(setProjects).catch(() => undefined);
  }, [client, publicId]);

  useEffect(() => {
    setDetail(null);
    load();
  }, [load]);

  // WS 实时刷新 + 重连全量校准（events 补传由 useTaskEvents 处理）
  useEffect(() => {
    if (!store) return;
    const offFrame = store.onFrame((frame) => {
      const f = frame as UserPushFrame;
      if (f.type === 'task.created') return;
      if (!('task_id' in f) || f.task_id !== publicId) return;
      switch (f.type) {
        case 'task.status':
          setDetail((prev) => (prev ? { ...prev, task: { ...prev.task, status: f.status as TaskStatus } } : prev));
          break;
        case 'task.message':
          setDetail((prev) =>
            prev && !prev.messages.some((m) => m.id === f.message.id) ? { ...prev, messages: [...prev.messages, f.message] } : prev,
          );
          break;
        case 'task.artifact':
          // 推送帧仅含摘要（无 mime_type）→ 重拉列表以决定 inline/attachment
          client
            .listArtifacts(publicId)
            .then((arts) => setDetail((prev) => (prev ? { ...prev, artifacts: arts } : prev)))
            .catch(() => undefined);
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
  }, [store, publicId, client, load]);

  const task = detail?.task ?? null;
  const terminal = task ? isTerminal(task.status) : false;

  const handleAnswer = async (m: Message, option: string): Promise<void> => {
    try {
      const res = await client.postMessage(publicId, { content: option });
      if ('answered' in res) load(); // 答复成功：刷新拿到 meta.answered + 新状态
    } catch (err) {
      setError(messageErrorText(errText(err)));
    }
  };

  const handleSend = async (content: string): Promise<boolean> => {
    try {
      const res = await client.postMessage(publicId, { content });
      if ('message' in res) {
        setDetail((prev) => (prev ? { ...prev, messages: [...prev.messages, res.message] } : prev));
      }
      return true;
    } catch (err) {
      setError(messageErrorText(errText(err)));
      return false;
    }
  };

  const handleCancel = async (): Promise<void> => {
    try {
      await client.cancelTask(publicId);
      load();
    } catch (err) {
      setError(actionErrorText(errText(err)));
    }
  };

  const handleRequeue = async (): Promise<void> => {
    try {
      await client.requeueTask(publicId);
      load();
    } catch (err) {
      setError(actionErrorText(errText(err)));
    }
  };

  if (!detail || !task) {
    return (
      <div className="task-detail" data-testid="task-detail">
        {error ? (
          <p role="alert" data-testid="detail-error" className="form-error">
            {error}
          </p>
        ) : (
          <p className="hint">加载中…</p>
        )}
      </div>
    );
  }

  const projectName = projects.find((p) => p.id === task.project_id)?.name ?? `project#${task.project_id}`;
  const agentName = task.agent_id === null ? null : (agents.find((a) => a.id === task.agent_id)?.name ?? `agent#${task.agent_id}`);
  const canRequeue = nextStatuses(task.status).includes('pending');

  return (
    <div className="task-detail" data-testid="task-detail">
      <header className="detail-header">
        <h1>
          <span className="task-pid">{task.public_id}</span> {task.title}
        </h1>
        <div className="detail-meta">
          <span className={`status-badge status-${task.status}`} data-testid="task-status">
            {STATUS_LABELS[task.status]}
          </span>
          <span>项目：{projectName}</span>
          {agentName ? <span>Agent：{agentName}</span> : null}
          <span>优先级：{PRIORITY_LABELS[task.priority]}</span>
          {task.cost_usd !== null ? <span>费用：${task.cost_usd.toFixed(2)}</span> : null}
          <span>创建：{formatDateTime(task.created_at)}</span>
        </div>
        <div className="detail-actions">
          {canCancel(task.status) ? (
            <button type="button" data-testid="cancel-task" onClick={() => void handleCancel()}>
              取消任务
            </button>
          ) : null}
          {canRequeue ? (
            <button type="button" data-testid="requeue-task" onClick={() => void handleRequeue()}>
              重新排队
            </button>
          ) : null}
          <button type="button" data-testid="followup-task" onClick={() => setFollowupOpen(true)}>
            接续任务
          </button>
        </div>
      </header>

      {error ? (
        <p role="alert" data-testid="detail-error" className="form-error">
          {error}
        </p>
      ) : null}

      {task.description ? <p className="detail-description">{task.description}</p> : null}
      {task.error ? <p className="form-error">错误：{task.error}</p> : null}
      {task.result_summary ? (
        <section className="result-summary">
          <h3>结果</h3>
          <p>{task.result_summary}</p>
        </section>
      ) : null}

      <MessageThread messages={detail.messages} terminal={terminal} onAnswer={handleAnswer} onSend={handleSend} />
      <StatusTimeline messages={detail.messages} />
      <EventsPanel events={events} loading={eventsLoading} error={eventsError} />
      <ArtifactsGallery artifacts={detail.artifacts} client={client} />
      <DiffCommitsPanel task={task} />

      {followupOpen ? <FollowupDialog client={client} publicId={publicId} onClose={() => setFollowupOpen(false)} /> : null}
    </div>
  );
}

function FollowupDialog({ client, publicId, onClose }: { client: ReturnType<typeof useAuth>['client']; publicId: string; onClose: () => void }): ReactElement {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    try {
      const t = await client.followupTask(publicId, {
        title: title.trim() || undefined,
        description: description.trim() || undefined,
      });
      onClose();
      navigate(`#/task/${t.public_id}`);
    } catch {
      /* 保留对话框供修改重试 */
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal testId="followup-dialog" title="接续任务" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <label htmlFor="fu-title">标题（可选）</label>
        <input id="fu-title" data-testid="followup-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={500} />
        <label htmlFor="fu-description">描述（可选）</label>
        <textarea id="fu-description" data-testid="followup-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
        <div className="form-actions">
          <button type="button" onClick={onClose}>
            取消
          </button>
          <button type="submit" disabled={busy}>
            创建接续
          </button>
        </div>
      </form>
    </Modal>
  );
}

