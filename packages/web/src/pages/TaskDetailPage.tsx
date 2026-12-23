import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { canCancel, isTerminal, nextStatuses, type TaskStatus } from '@taskrelay/shared';
import { ApiError } from '../api/client';
import { PRIORITY_LABELS, STATUS_LABELS } from '../constants';
import { formatDateTime, formatDuration, parseDbTimestamp } from '../format';
import { navigate } from '../router';
import { useAuth } from '../state/auth';
import { ArtifactsGallery, isInlineArtifact } from '../components/ArtifactsGallery';
import { CancelTaskDialog, ROLLBACK_ELIGIBLE_STATUSES } from '../components/CancelTaskDialog';
import { Markdown } from '../components/Markdown';
import { DiffCommitsPanel } from '../components/DiffCommitsPanel';
import { EditTaskDialog } from '../components/EditTaskDialog';
import { TaskConversation } from '../components/TaskConversation';
import { NewTaskDialog } from '../components/NewTaskDialog';
import { StatusTimeline } from '../components/StatusTimeline';
import { TaskChain } from '../components/TaskChain';
import { TaskInfoCard } from '../components/TaskInfoCard';
import { useWsStore } from '../ws/context';
import { useTaskEvents } from '../ws/useTaskEvents';
import type { Agent, Message, Project, TaskDetail, UserPushFrame } from '../api/types';

/** 结果摘要超过该长度折叠为可展开块（避免成果区被长文淹没） */
const RESULT_COLLAPSE_LEN = 300;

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
    case 'not_cancellable':
      return '当前状态不可取消';
    case 'rollback_unsupported':
      return 'Agent 版本过旧，不支持回滚（升级后可用）';
    case 'not_terminal':
      return '仅已完成/失败/已取消的任务可归档';
    case 'already_archived':
      return '任务已在归档区';
    case 'not_archived':
      return '任务不在归档区';
    default:
      return code;
  }
}

export interface TaskDetailPageProps {
  publicId: string;
}

/**
 * 任务详情（阅读体验重构）：页头信息带（标题/动作/属性行）+ 横向谱系带 + 双栏布局——
 * 左主栏 = 任务描述(Markdown) → 对话流（question 选项答复 + 实时进度气泡 + 参考图/效果图气泡）→
 * 成果区（result_summary Markdown + diff/commits）；右栏 sticky = 里程碑时间线 + 信息卡 + 产物画廊。
 * 效果图（可视化验收回传）消息化进对话流（不再独立 gallery）；cancel/requeue/followup + WS 实时刷新/重连校准。
 */
export function TaskDetailPage({ publicId }: TaskDetailPageProps): ReactElement {
  const { client } = useAuth();
  const store = useWsStore();
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [followupOpen, setFollowupOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  /** 取消确认框（§9：running/waiting_confirm 附「同时回滚本次任务的更改」复选框） */
  const [cancelOpen, setCancelOpen] = useState(false);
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
  const hasOutcome = task ? Boolean(task.result_summary || task.diff_snapshot || task.commits_json) : false;
  // 效果图消息化：Agent 可视化验收回传（kind=effect 内联图）以 Agent 气泡进对话流执行末期；
  // 用户参考图（kind=screenshot 内联图）作我方气泡进对话流；其余产物走右栏附件画廊
  const effectImages = detail ? detail.artifacts.filter((a) => a.kind === 'effect' && isInlineArtifact(a)) : [];
  const referenceImages = detail ? detail.artifacts.filter((a) => a.kind === 'screenshot' && isInlineArtifact(a)) : [];
  const otherArtifacts = detail
    ? detail.artifacts.filter((a) => !((a.kind === 'effect' || a.kind === 'screenshot') && isInlineArtifact(a)))
    : [];

  const handleAnswer = async (_m: Message, option: string): Promise<void> => {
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

  const handleCancel = async (rollback: boolean): Promise<void> => {
    try {
      await client.cancelTask(publicId, rollback ? { rollback: true } : undefined);
      setCancelOpen(false);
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

  const handleArchive = async (): Promise<void> => {
    try {
      await client.archiveTask(publicId);
      load();
    } catch (err) {
      // 幂等容忍：重复点击/他端已归档（409 already_archived）= 目标状态已达成 → 刷新而非报错
      if (errText(err) === 'already_archived') load();
      else setError(actionErrorText(errText(err)));
    }
  };

  const handleUnarchive = async (): Promise<void> => {
    try {
      await client.unarchiveTask(publicId);
      load();
    } catch (err) {
      // 幂等容忍：他端已解档（409 not_archived）= 已在看板 → 刷新而非报错
      if (errText(err) === 'not_archived') load();
      else setError(actionErrorText(errText(err)));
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
  // 接续自：当前节点在 chain 上的 followup_of（源任务 public 编号；null/悬空不渲染链接）
  const followupParent = detail.chain?.find((n) => n.public_id === task.public_id)?.followup_of ?? null;
  // 创建→完成耗时（看板便签同口径：parseDbTimestamp 修正 UTC 无时区标记串的 +8h 虚高）
  const createdMs = parseDbTimestamp(task.created_at);
  const finishedMs = task.finished_at ? parseDbTimestamp(task.finished_at) : Number.NaN;
  const duration =
    !Number.isNaN(createdMs) && !Number.isNaN(finishedMs) && finishedMs >= createdMs ? formatDuration(finishedMs - createdMs) : null;

  // 动作按钮图例（T-40）：按当前可见按钮动态组装一行浅色小字说明各按钮含义
  const actionHints: string[] = [];
  if (task.status === 'pending') actionHints.push('编辑：修改待认领任务的标题/描述/优先级');
  if (canCancel(task.status)) actionHints.push('取消：终止执行，任务置为已取消');
  if (canRequeue) actionHints.push('重新排队：退回待认领泳道重新派发');
  if (terminal && !task.archived_at) actionHints.push('归档：移入归档区留档，不再占用看板');
  if (task.archived_at) actionHints.push('取消归档：移回看板');
  actionHints.push('接续：以本任务上下文新建后续任务');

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
          {task.archived_at ? (
            <span className="archived-badge" data-testid="archived-badge" title={`归档于 ${formatDateTime(task.archived_at)}`}>
              已归档
            </span>
          ) : null}
          <span className="meta-item">优先级：{PRIORITY_LABELS[task.priority]}</span>
          <span className="meta-item">项目：{projectName}</span>
          {agentName ? <span className="meta-item">Agent：{agentName}</span> : null}
          {followupParent ? (
            <button
              type="button"
              className="meta-link"
              data-testid="followup-parent-link"
              title={`跳转到源任务 ${followupParent}`}
              onClick={() => navigate(`#/task/${followupParent}`)}
            >
              接续自 {followupParent}
            </button>
          ) : null}
          <span className="meta-item">创建：{formatDateTime(task.created_at)}</span>
          {task.finished_at ? (
            <span className="meta-item">
              完成：{formatDateTime(task.finished_at)}
              {duration ? `（耗时 ${duration}）` : ''}
            </span>
          ) : null}
        </div>
        <div className="detail-actions">
          {task.status === 'pending' ? (
            <button type="button" data-testid="edit-task" onClick={() => setEditOpen(true)}>
              <Icon name="square-pen" />
              编辑任务
            </button>
          ) : null}
          {canCancel(task.status) ? (
            <button type="button" data-testid="cancel-task" onClick={() => void handleCancel(false)}>
              <Icon name="ban" />
              取消任务
            </button>
          ) : null}
          {ROLLBACK_ELIGIBLE_STATUSES.includes(task.status) && task.agent_id !== null ? (
            /* §9 取消并回滚独立入口（tp- 契约：主按钮钉死即时普通取消）；running/waiting_confirm 专属。
               agent 无 caps 时对话框内提示「版本过旧」并降级普通取消。 */
            <button
              type="button"
              data-testid="cancel-rollback-task"
              title="取消任务并回滚其更改（工作区恢复执行前基线，已推送提交 revert）"
              onClick={() => setCancelOpen(true)}
            >
              <Icon name="undo-2" />
              取消并回滚
            </button>
          ) : null}
          {canRequeue ? (
            <button type="button" data-testid="requeue-task" onClick={() => void handleRequeue()}>
              <Icon name="rotate-ccw" />
              重新排队
            </button>
          ) : null}
          {terminal && !task.archived_at ? (
            <button type="button" data-testid="archive-task" onClick={() => void handleArchive()}>
              <Icon name="archive" />
              归档任务
            </button>
          ) : null}
          {task.archived_at ? (
            <button type="button" data-testid="unarchive-task" onClick={() => void handleUnarchive()}>
              <Icon name="archive-restore" />
              取消归档
            </button>
          ) : null}
          <button type="button" data-testid="followup-task" onClick={() => setFollowupOpen(true)}>
            <Icon name="git-branch" />
            接续任务
          </button>
        </div>
        {/* 动作图例（T-40）：解释当前可见动作按钮的含义 */}
        <p className="field-hint detail-actions-hint" data-testid="detail-actions-hint">
          {actionHints.join('；')}
        </p>
      </header>

      {/* 任务链条（前置任务追溯）：followup_of 谱系；旧版响应缺 chain 字段时容错为空 */}
      <TaskChain chain={detail.chain ?? []} currentPublicId={task.public_id} />

      {error ? (
        <p role="alert" data-testid="detail-error" className="form-error">
          {error}
        </p>
      ) : null}

      {task.error ? <p className="form-error">错误：{task.error}</p> : null}

      {/* 双栏布局（≥1440px）：左主栏 = 阅读动线（任务描述 → 对话流 → 成果区）；
          右栏 sticky = 里程碑时间线 + 信息卡 + 文档产物 gallery。<1440px 单栏堆叠（CSS 断点控制）。 */}
      <div className="detail-columns" data-testid="detail-columns">
        <div className="detail-main">
          <section className="task-content" data-testid="task-content" aria-label="任务内容">
            <h3>任务内容</h3>
            {task.description ? (
              <Markdown content={task.description} className="detail-description-md" />
            ) : (
              <p className="hint">未填写任务描述</p>
            )}
          </section>

          <TaskConversation
            messages={detail.messages}
            events={events}
            referenceImages={referenceImages}
            effectImages={effectImages}
            client={client}
            terminal={terminal}
            loading={eventsLoading}
            error={eventsError}
            onAnswer={handleAnswer}
            onSend={handleSend}
          />

          {hasOutcome ? (
            <section className="result-section" data-testid="result-section" aria-label="成果">
              <h3>成果</h3>
              {/* 分区说明（T-40）：成果区内容与读法 */}
              <p className="field-hint">Agent 执行完成后回传的成果：结果摘要、变更文件与 diff、提交记录</p>
              {task.result_summary ? (
                task.result_summary.length > RESULT_COLLAPSE_LEN ? (
                  <details className="result-summary" data-testid="result-summary">
                    <summary>结果摘要（展开查看全文）</summary>
                    {/* P1：结果摘要以共享 Markdown 组件渲染（XSS 安全：raw HTML 丢弃/链接限 http(s)/图片不渲染） */}
                    <Markdown content={task.result_summary} className="result-summary-md" />
                  </details>
                ) : (
                  <Markdown content={task.result_summary} className="result-summary-md" testId="result-summary" />
                )
              ) : null}
              <DiffCommitsPanel task={task} />
            </section>
          ) : null}
        </div>

        <aside className="detail-aside" data-testid="detail-aside" aria-label="任务信息区">
          <StatusTimeline messages={detail.messages} task={task} />
          <TaskInfoCard task={task} />
          <ArtifactsGallery artifacts={otherArtifacts} client={client} hint="任务执行产物与上传文件：点击缩略图预览、名称下载" />
        </aside>
      </div>

      {editOpen ? (
        <EditTaskDialog
          task={task}
          projects={projects}
          client={client}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            setEditOpen(false);
            load();
          }}
        />
      ) : null}

      {followupOpen ? (
        <NewTaskDialog
          projects={projects}
          client={client}
          followupSource={{
            publicId: task.public_id,
            title: task.title,
            description: task.description,
            projectId: task.project_id,
          }}
          onClose={() => setFollowupOpen(false)}
          onCreated={(newId) => {
            setFollowupOpen(false);
            navigate(`#/task/${newId}`);
          }}
        />
      ) : null}

      {cancelOpen ? (
        <CancelTaskDialog
          task={task}
          agents={agents}
          intent="rollback"
          onClose={() => setCancelOpen(false)}
          onConfirm={(rollback) => void handleCancel(rollback)}
        />
      ) : null}
    </div>
  );
}

