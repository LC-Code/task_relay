import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { EntityAvatar } from '../components/EntityAvatar';
import { canCancel, isTerminal, nextStatuses, type TaskStatus } from '@taskrelay/shared';
import { ApiError } from '../api/client';
import { PRIORITY_LABELS, STATUS_LABELS } from '../constants';
import { formatDateTime, formatDuration, parseDbTimestamp } from '../format';
import { goBack, navigate } from '../router';
import { useAuth } from '../state/auth';
import { cacheKeys } from '../cache/keys';
import { useCachedState } from '../hooks/useCachedState';
import { ArtifactsGallery, isInlineArtifact } from '../components/ArtifactsGallery';
import { CancelTaskDialog, ROLLBACK_ELIGIBLE_STATUSES } from '../components/CancelTaskDialog';
import { ChangesPanel } from '../components/ChangesPanel';
import { EditTaskDialog } from '../components/EditTaskDialog';
import { Skeleton } from '../components/Skeleton';
import { TaskConversation } from '../components/TaskConversation';
import { NewTaskDialog } from '../components/NewTaskDialog';
import { StatusTimeline } from '../components/StatusTimeline';
import { TaskChain } from '../components/TaskChain';
import { TaskInfoCard } from '../components/TaskInfoCard';
import { useWsStore } from '../ws/context';
import { useTaskEvents } from '../ws/useTaskEvents';
import type { Agent, Message, Project, TaskDetail, UserPushFrame } from '../api/types';

function errText(err: unknown): string {
  return err instanceof ApiError ? err.code : 'request_failed';
}

function messageErrorText(code: string): string {
  return code === 'terminal_state' ? '任务已终止，无法发送消息' : code;
}

/**
 * 消息合并进详情（按 id 去重 + 按 id 排序）：WS task.message 帧与 REST 发送返回两个入口共用。
 * T-63 回归修复：hub 落库后立即推 WS 帧、REST 响应经 HTTP 往返晚到——此前 REST 分支裸 append
 * 无去重，同一条用户消息渲染两条、刷新才恢复；两入口统一走本合并后无论到达顺序均幂等。
 */
function mergeMessage(prev: TaskDetail | null, incoming: Message): TaskDetail | null {
  if (!prev) return prev;
  if (prev.messages.some((m) => m.id === incoming.id)) return prev;
  return { ...prev, messages: [...prev.messages, incoming].sort((a, b) => a.id - b.id) };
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
 * 任务详情（全对话化 · T-67 布局改版）：固定头部（标题栏[返回看板+编号/标题+状态+动作] →
 * 属性行 → 谱系链条折叠带[与动作图例同线]）+ 双栏内容区——左主栏 = 单一对话流
 * （消息区内部滚动、输入框钉底；首条任务消息(描述+参考图) → question 选项答复/实时进度/
 * 消息/效果图 → 末条结果消息）；右栏 = 里程碑时间线 + 信息卡 + 产物画廊（列内独立滚动）。
 * ≥1440px 骨架锁高（页面级滚动消失，两列各自内滚）；窄屏单栏随页滚、对话卡定高内滚。
 * cancel/requeue/followup + WS 实时刷新/重连校准。
 */
export function TaskDetailPage({ publicId }: TaskDetailPageProps): ReactElement {
  const { client } = useAuth();
  const store = useWsStore();
  // T-117 查询缓存：详情按 publicId 为键——二次进入/链内跳转命中即渲染旧数据；
  // key 变化（T-1 → T-2）hook 渲染期同步重置为新键值，不再显式置 null 致空白
  const [detail, setDetail] = useCachedState<TaskDetail | null>(cacheKeys.taskDetail(publicId), null);
  const [agentsRaw, setAgents] = useCachedState<Agent[] | null>(cacheKeys.agents, null);
  const agents = agentsRaw ?? [];
  const [projectsRaw, setProjects] = useCachedState<Project[] | null>(cacheKeys.projects, null);
  const projects = projectsRaw ?? [];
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
    // 不再显式 setDetail(null)（T-117）：键控缓存 hook 在 publicId 变化时渲染期同步重置，
    // 重进/跳转立即呈现缓存旧数据，load() 后台静默重取就地更新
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
          setDetail((prev) => mergeMessage(prev, f.message));
          break;
        case 'task.artifact':
          // 推送帧仅含摘要（无 mime_type）→ 重拉列表以决定 inline/attachment
          client
            .listArtifacts(publicId)
            .then((arts) => setDetail((prev) => (prev ? { ...prev, artifacts: arts } : prev)))
            .catch(() => undefined);
          break;
        case 'task.live_diff':
          // 执行中实时 diff（T-79 乙；T-98 帧瘦身）：最新态覆盖式更新任务行 live_diff_files
          // 清单镜像（帧只带清单元数据，全文弹窗按需拉取；「最新态」语义：同任务同列
          // last-writer-wins；断线重连由 load() 从 REST 任务行校准）
          setDetail((prev) =>
            prev && prev.task.public_id === f.task_id
              ? { ...prev, task: { ...prev.task, live_diff_files: f.files, live_diff_truncated: f.truncated ? 1 : 0, live_diff_at: f.updated_at } }
              : prev,
          );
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
  // 效果图消息化：Agent 可视化验收回传（kind=effect 内联图）以 Agent 气泡进对话流执行末期；
  // 用户参考图（kind=screenshot 内联图）作首条任务消息气泡附图；其余产物走右栏附件画廊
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
        // 与 WS task.message 帧同路径合并（去重 + 排序）：WS 帧常先于本响应到达（T-63 回归）
        setDetail((prev) => mergeMessage(prev, res.message));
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
      <div className="task-detail page" data-testid="task-detail">
        {error ? (
          <p role="alert" data-testid="detail-error" className="form-error">
            {error}
          </p>
        ) : (
          /* 首次进入无缓存：骨架屏占位（T-117；缓存命中不会进此分支） */
          <Skeleton testId="task-detail-skeleton" rows={6} />
        )}
      </div>
    );
  }

  const project = projects.find((p) => p.id === task.project_id);
  const projectName = project?.name ?? `project#${task.project_id}`;
  const agentName = task.agent_id === null ? null : (agents.find((a) => a.id === task.agent_id)?.name ?? `agent#${task.agent_id}`);
  const canRequeue = nextStatuses(task.status).includes('pending');
  // 接续自：当前节点在 chain 上的 followup_of（源任务 public 编号；null/悬空不渲染链接）
  const followupParent = detail.chain?.find((n) => n.public_id === task.public_id)?.followup_of ?? null;
  // 需求沟通会话（T-β 伴随频道互链）：由会话「转为任务」转出时非空；0.x 旧 hub 无此字段容错
  const chatSessionId = task.chat_session_id ?? null;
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
    <div className="task-detail page" data-testid="task-detail">
      <header className="detail-header">
        {/* 标题栏（桌面+移动统一）：返回看板 + 编号/标题（单行省略）+ 状态徽标 + 动作组 */}
        <div className="detail-titlebar">
          <button
            type="button"
            className="detail-back"
            data-testid="detail-back"
            aria-label="返回任务看板"
            title="返回任务看板（优先回上一页，深链回落看板）"
            onClick={() => goBack('#/board')}
          >
            <Icon name="chevron-down" />
          </button>
          <h1 className="detail-title" data-testid="detail-title">
            <span className="task-pid">{task.public_id}</span>
            <span className="detail-title-text" title={task.title}>
              {task.title}
            </span>
          </h1>
          <span className={`status-badge status-${task.status}`} data-testid="task-status">
            {STATUS_LABELS[task.status]}
          </span>
          {task.archived_at ? (
            <span className="archived-badge" data-testid="archived-badge" title={`归档于 ${formatDateTime(task.archived_at)}`}>
              已归档
            </span>
          ) : null}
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
        </div>

        {/* 属性行：优先级/项目/Agent/接续自/创建→完成（耗时） */}
        <div className="detail-meta">
          <span className="meta-item">优先级：{PRIORITY_LABELS[task.priority]}</span>
          <span className="meta-item">
            <EntityAvatar name={projectName} color={project?.color} testId="meta-project-avatar" />
            项目：{projectName}
          </span>
          {agentName ? (
            <span className="meta-item">
              <EntityAvatar name={agentName} testId="meta-agent-avatar" />
              Agent：{agentName}
            </span>
          ) : null}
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
          {/* 需求沟通会话互链（T-β）：非空 = 本任务由会话转出，会话为其伴随频道
              （存续期可继续沟通，终态后归档只读） */}
          {chatSessionId ? (
            <button
              type="button"
              className="meta-link"
              data-testid="chat-session-link"
              title="查看本任务的需求沟通会话（伴随频道）"
              onClick={() => navigate(`#/chats/${chatSessionId}`)}
            >
              沟通会话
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

        {/* 链条行：折叠谱系带 + 动作图例同线（固定头部合计 ≤3 行：标题栏/属性行/本行）；
            无谱系时 TaskChain 不渲染、图例独占整行 */}
        <div className="detail-chainrow">
          {/* 任务链条（前置任务追溯）：followup_of 谱系；旧版响应缺 chain 字段时容错为空 */}
          <TaskChain chain={detail.chain ?? []} currentPublicId={task.public_id} collapsible />
          {/* 动作图例（T-40）：解释当前可见动作按钮的含义 */}
          <p className="field-hint detail-actions-hint" data-testid="detail-actions-hint" title={actionHints.join('；')}>
            {actionHints.join('；')}
          </p>
        </div>
      </header>

      <div className="page-body">

      {error ? (
        <p role="alert" data-testid="detail-error" className="form-error">
          {error}
        </p>
      ) : null}

      {/* 双栏布局（≥1440px，骨架锁高）：左主栏 = 单一对话流（首条任务消息 → 过程 → 末条结果消息，
          消息区内部滚动、输入框钉底；原「任务内容」「成果」区块已消息化）；右栏 = 里程碑时间线 +
          信息卡 + 文档产物 gallery（列内独立滚动）。<1440px 单栏随页滚、对话卡定高内滚（CSS 断点控制）。 */}
      <div className="detail-columns" data-testid="detail-columns">
        <div className="detail-main">
          <TaskConversation
            task={task}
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
        </div>

        <aside className="detail-aside" data-testid="detail-aside" aria-label="任务信息区">
          <StatusTimeline messages={detail.messages} task={task} />
          {/* 变更卡（T-79 文件改动 / T-93 终态接力；T-98 清单化）：执行中实时展示改动文件——
              乙=文件清单（WS task.live_diff 帧实时更新 / REST 任务行断线重连兜底，无内联展开，
              点条目开变更详情弹窗按需拉全文），甲=事件时间线；终态后同槽位无缝切换为最终
              「变更」卡（diff_snapshot 文件列表 + 提交简表，T-93 行为本任务不动） */}
          <ChangesPanel
            task={task}
            events={events}
            client={client}
            liveDiff={
              task.live_diff_files && task.live_diff_files.length > 0
                ? { files: task.live_diff_files, truncated: task.live_diff_truncated === 1 || task.live_diff_truncated === true, updatedAt: task.live_diff_at ?? null }
                : null
            }
          />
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
            // 源任务沟通会话（T-80 接续继承候选）：对话框按会话现状分派继承复活/降级新建；
            // null = 源任务无会话（新建通道，现状不变）
            chatSessionId: task.chat_session_id ?? null,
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
    </div>
  );
}

