import { useState, type FormEvent, type ReactElement } from 'react';
import { PRIORITIES, type Priority } from '@taskrelay/shared';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { PRIORITY_LABELS } from '../constants';
import type { Project } from '../api/types';
import { Modal } from './Modal';

export interface NewTaskDialogProps {
  projects: Project[];
  onClose: () => void;
  onCreated: (publicId: string) => void;
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
}

/** 新建任务对话框：字段与 CreateTaskRequestSchema 对齐（.strict() → 只发非空键） */
export function NewTaskDialog({ projects, onClose, onCreated, client }: NewTaskDialogProps): ReactElement {
  const api = client ?? getDefaultClient();
  const [projectId, setProjectId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState('');
  const [timeoutS, setTimeoutS] = useState('');
  const [budget, setBudget] = useState('');
  const [autoCommit, setAutoCommit] = useState(false);
  const [followupOf, setFollowupOf] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setFormError(null);
    setServerError(null);
    const trimmedTitle = title.trim();
    if (!projectId) {
      setFormError('请选择项目');
      return;
    }
    if (!trimmedTitle) {
      setFormError('标题不能为空');
      return;
    }
    setBusy(true);
    try {
      const task = await api.createTask({
        project_id: Number(projectId),
        title: trimmedTitle,
        description: description.trim() || undefined,
        priority: (priority || undefined) as Priority | undefined,
        timeout_s: timeoutS.trim() ? Number(timeoutS) : undefined,
        max_budget_usd: budget.trim() ? Number(budget) : undefined,
        auto_commit_push: autoCommit || undefined,
        followup_of: followupOf.trim() || undefined,
      });
      onCreated(task.public_id);
    } catch (err) {
      setServerError(err instanceof ApiError ? err.code : 'create_failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal testId="new-task-dialog" title="新建任务" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} className="task-form" noValidate>
        <label htmlFor="nt-project">项目</label>
        <select id="nt-project" data-testid="task-project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          <option value="">选择项目…</option>
          {projects.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.name}
            </option>
          ))}
        </select>

        <label htmlFor="nt-title">标题</label>
        <input id="nt-title" data-testid="task-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={500} />

        <label htmlFor="nt-description">描述</label>
        <textarea id="nt-description" data-testid="task-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={4} />

        <label htmlFor="nt-priority">优先级</label>
        <select id="nt-priority" data-testid="task-priority" value={priority} onChange={(e) => setPriority(e.target.value)}>
          <option value="">默认</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABELS[p]}
            </option>
          ))}
        </select>

        <label htmlFor="nt-timeout">超时(秒)</label>
        <input id="nt-timeout" data-testid="task-timeout" type="number" min={1} value={timeoutS} onChange={(e) => setTimeoutS(e.target.value)} />

        <label htmlFor="nt-budget">预算(USD)</label>
        <input id="nt-budget" data-testid="task-budget" type="number" min={0} step="0.01" value={budget} onChange={(e) => setBudget(e.target.value)} />

        <label htmlFor="nt-autocommit">
          <input id="nt-autocommit" data-testid="task-autocommit" type="checkbox" checked={autoCommit} onChange={(e) => setAutoCommit(e.target.checked)} />
          自动提交推送
        </label>

        <label htmlFor="nt-followup">参考接续任务</label>
        <input
          id="nt-followup"
          data-testid="task-followup"
          value={followupOf}
          onChange={(e) => setFollowupOf(e.target.value)}
          placeholder="来源任务编号，如 T-5"
        />

        {formError ? (
          <p role="alert" className="form-error">
            {formError}
          </p>
        ) : null}
        {serverError ? <p className="form-error server-error">{serverError}</p> : null}

        <div className="form-actions">
          <button type="button" onClick={onClose}>
            取消
          </button>
          <button type="submit" data-testid="task-create-submit" disabled={busy}>
            创建
          </button>
        </div>
      </form>
    </Modal>
  );
}