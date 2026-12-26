import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { BackButton } from '../components/mobile/BackButton';
import { useIsMobile } from '../hooks/useIsMobile';
import { ApiError } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { timezoneOptions } from '../constants';
import { formatDateTime } from '../format';
import { useAuth } from '../state/auth';
import { useCachedState } from '../hooks/useCachedState';
import { Modal } from '../components/Modal';
import { Select } from '../components/Select';
import { Skeleton } from '../components/Skeleton';
import type { Agent, Project, Schedule } from '../api/types';

function scheduleErrorText(code: string): string {
  switch (code) {
    case 'invalid_cron':
      return 'cron 表达式无效';
    case 'invalid_request':
      return '输入格式不正确';
    case 'not_found':
      return '项目/Agent 不存在';
    default:
      return code;
  }
}

interface ScheduleFormState {
  name: string;
  cron: string;
  timezone: string;
  prompt: string;
  projectId: string;
  agentId: string;
}

const EMPTY_FORM: ScheduleFormState = { name: '', cron: '', timezone: '', prompt: '', projectId: '', agentId: '' };

/** 调度管理：CRUD（cron + 时区 + prompt 模板 + 项目/agent）+ 启用开关 */
export function SchedulesPage(): ReactElement {
  const { client } = useAuth();
  const isMobile = useIsMobile();
  // T-117 查询缓存（共享键）：二次进入命中即渲染旧列表，load() 后台静默重取；首访骨架屏
  const [schedulesRaw, setSchedules] = useCachedState<Schedule[] | null>(cacheKeys.schedules, null);
  const schedules = schedulesRaw ?? [];
  const [projectsRaw, setProjects] = useCachedState<Project[] | null>(cacheKeys.projects, null);
  const projects = projectsRaw ?? [];
  const [agentsRaw, setAgents] = useCachedState<Agent[] | null>(cacheKeys.agents, null);
  const agents = agentsRaw ?? [];
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<ScheduleFormState>(EMPTY_FORM);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const timezones = timezoneOptions();

  const load = useCallback(() => {
    Promise.all([client.listSchedules(), client.listProjects(), client.listAgents()])
      .then(([s, p, a]) => {
        setSchedules(s);
        setProjects(p);
        setAgents(a);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err.code : 'load_failed'));
  }, [client]);

  useEffect(() => {
    load();
  }, [load]);

  const set = (patch: Partial<ScheduleFormState>): void => setForm((prev) => ({ ...prev, ...patch }));

  const closeForm = (): void => {
    setFormOpen(false);
    setEditing(null);
    setForm(EMPTY_FORM);
  };

  const openCreate = (): void => {
    closeForm();
    setFormOpen(true);
  };

  const startEdit = (s: Schedule): void => {
    setEditing(s);
    setError(null);
    setFormOpen(true);
    set({
      name: s.name,
      cron: s.cron,
      timezone: s.timezone,
      prompt: s.prompt_template,
      projectId: String(s.project_id),
      agentId: s.agent_id === null ? '' : String(s.agent_id),
    });
  };

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    if (!form.name.trim() || !form.cron.trim() || !form.timezone || !form.prompt.trim() || !form.projectId) {
      setError('名称/cron/时区/prompt 模板/项目为必填');
      return;
    }
    setBusy(true);
    try {
      const payload = {
        name: form.name.trim(),
        cron: form.cron.trim(),
        timezone: form.timezone,
        prompt_template: form.prompt,
        project_id: Number(form.projectId),
        agent_id: form.agentId ? Number(form.agentId) : undefined,
      };
      if (editing) await client.updateSchedule(editing.id, payload);
      else await client.createSchedule(payload);
      closeForm();
      load();
    } catch (err) {
      setError(scheduleErrorText(err instanceof ApiError ? err.code : 'save_failed'));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (s: Schedule): Promise<void> => {
    try {
      await client.updateSchedule(s.id, { enabled: !s.enabled });
      load();
    } catch (err) {
      setError(scheduleErrorText(err instanceof ApiError ? err.code : 'toggle_failed'));
    }
  };

  const remove = async (s: Schedule): Promise<void> => {
    try {
      await client.deleteSchedule(s.id);
      if (editing?.id === s.id) {
        setEditing(null);
        setForm(EMPTY_FORM);
      }
      load();
    } catch (err) {
      setError(scheduleErrorText(err instanceof ApiError ? err.code : 'delete_failed'));
    }
  };

  return (
    <div className="schedules-page page" data-testid="schedules-page">
      <div className="board-header">
      {isMobile ? <BackButton fallback="#/more" /> : null}
        <h1>调度</h1>
        <button type="button" data-testid="schedule-create-open" onClick={openCreate}>
          <Icon name="plus" />
          新建调度
        </button>
        {/* 页面级模块说明（T-40）；T-123 收进标题栏横条固定不随内容滚走 */}
        <p className="page-desc" data-testid="schedules-page-desc">
          调度按 cron 时间表自动创建任务并派发给指定 Agent（或进入待认领泳道等待认领），适合每日构建、周期巡检等重复性任务。
        </p>
      </div>
      <div className="page-body">
      {error ? (
        <p role="alert" className="form-error" data-testid="schedules-error">
          {error}
        </p>
      ) : null}

      {formOpen ? (
      <Modal testId="schedule-form-modal" title={editing ? `编辑调度「${editing.name}」` : '新建调度'} onClose={closeForm}>
      <form data-testid="schedule-form" onSubmit={(e) => void submit(e)} noValidate>
        <label htmlFor="sc-name">名称</label>
        <input id="sc-name" data-testid="schedule-name" value={form.name} onChange={(e) => set({ name: e.target.value })} maxLength={200} />
        <span className="field-hint">调度展示名称，便于识别</span>
        <label htmlFor="sc-cron">cron 表达式</label>
        <input id="sc-cron" data-testid="schedule-cron" value={form.cron} onChange={(e) => set({ cron: e.target.value })} placeholder="0 2 * * *" maxLength={200} />
        <span className="field-hint">触发时刻表，5 段 cron（分 时 日 月 星期），如 0 2 * * * 即每天 02:00</span>
        <label htmlFor="sc-timezone">时区</label>
        <Select
          selectId="sc-timezone"
          testId="schedule-timezone"
          value={form.timezone}
          placeholder="选择时区…"
          options={timezones.map((tz) => ({ value: tz, label: tz }))}
          onChange={(v) => set({ timezone: v })}
        />
        <span className="field-hint">cron 表达式按此时区解释（机器跨时区时注意核对）</span>
        <label htmlFor="sc-prompt">prompt 模板</label>
        <textarea id="sc-prompt" data-testid="schedule-prompt" value={form.prompt} onChange={(e) => set({ prompt: e.target.value })} rows={3} />
        <span className="field-hint">触发时自动生成的任务内容，写入新任务描述交给 Agent 执行</span>
        <label htmlFor="sc-project">项目</label>
        <Select
          selectId="sc-project"
          testId="schedule-project"
          value={form.projectId}
          placeholder="选择项目…"
          options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
          onChange={(v) => set({ projectId: v })}
        />
        <span className="field-hint">自动创建的任务归属的项目</span>
        <label htmlFor="sc-agent">Agent（可选）</label>
        <Select
          selectId="sc-agent"
          testId="schedule-agent"
          value={form.agentId}
          placeholder="不指定（等待认领）"
          options={agents.map((a) => ({ value: String(a.id), label: a.name }))}
          onChange={(v) => set({ agentId: v })}
        />
        <span className="field-hint">指定执行该任务的 Agent；不指定则任务进入待认领泳道等待本项目 Agent 认领</span>
        <div className="form-actions">
          <button type="button" onClick={closeForm}>
            <Icon name="x" />
            取消
          </button>
          <button type="submit" data-testid="schedule-submit" disabled={busy}>
            {editing ? <Icon name="check" /> : <Icon name="plus" />}
            {editing ? '保存' : '创建'}
          </button>
        </div>
      </form>
      </Modal>
      ) : null}

      {/* T-117 首次进入无缓存：骨架屏占位（二次进入缓存命中直接渲染表格） */}
      {schedulesRaw === null ? <Skeleton testId="schedules-skeleton" rows={5} /> : (
        <table className="schedules-list">
          <thead>
            <tr>
              <th>名称</th>
              <th>cron</th>
              <th>时区</th>
              <th>prompt 模板</th>
              <th>Agent</th>
              <th>状态</th>
              <th>下次运行</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {schedules.map((s) => (
              <tr key={s.id} data-testid={`schedule-row-${s.id}`}>
                <td data-label="名称">{s.name}</td>
                <td data-label="cron">
                  <code>{s.cron}</code>
                </td>
                <td data-label="时区">{s.timezone}</td>
                <td data-label="prompt 模板" className="truncate">
                  {s.prompt_template}
                </td>
                <td data-label="Agent">{s.agent_id === null ? '—' : (agents.find((a) => a.id === s.agent_id)?.name ?? `agent#${s.agent_id}`)}</td>
                <td data-label="状态">{s.enabled ? '已启用' : '已停用'}</td>
                <td data-label="下次运行">{formatDateTime(s.next_run_at)}</td>
                <td>
                  <button type="button" data-testid={`schedule-toggle-${s.id}`} onClick={() => void toggle(s)}>
                    {s.enabled ? <Icon name="circle-x" /> : <Icon name="circle-check" />}
                    {s.enabled ? '停用' : '启用'}
                  </button>
                  <button type="button" data-testid={`schedule-edit-${s.id}`} onClick={() => startEdit(s)}>
                    <Icon name="square-pen" />
                    编辑
                  </button>
                  <button type="button" data-testid={`schedule-delete-${s.id}`} onClick={() => void remove(s)}>
                    <Icon name="trash-2" />
                    删除
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      </div>
    </div>
  );
}