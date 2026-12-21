import { useState, type FormEvent, type ReactElement } from 'react';
import { Icon } from './Icon';
import { PRIORITIES, type Priority } from '@taskrelay/shared';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { PRIORITY_LABELS } from '../constants';
import type { Project, Task } from '../api/types';
import { Modal } from './Modal';

export interface EditTaskDialogProps {
  /** 被编辑任务（仅 pending 待认领任务可编辑；Hub 侧强制守卫） */
  task: Task;
  projects: Project[];
  onClose: () => void;
  /** 保存成功：回传 Hub 返回的最新任务行（调用方据此原地更新列表/详情） */
  onSaved: (task: Task) => void;
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
}

/** 服务端错误码 → 用户文案（未映射码原样展示） */
function editErrorText(code: string): string {
  switch (code) {
    case 'not_editable':
      return '任务已被认领或状态已变化，仅待认领任务可编辑';
    case 'project_not_found':
      return '项目不存在或无权访问';
    case 'not_found':
      return '任务不存在';
    case 'invalid_request':
      return '提交内容不合法（标题/描述/优先级/项目校验未通过）';
    default:
      return code;
  }
}

/**
 * 编辑任务对话框（待领取治理）：字段与创建表单的可编辑子集对齐
 * （项目/标题/描述/优先级/自动提交），预填当前任务值；提交走 PATCH /api/tasks/:publicId。
 * 图片附件/接续引用不可编辑（创建时定稿；编辑描述文本即可）。
 */
export function EditTaskDialog({ task, projects, onClose, onSaved, client }: EditTaskDialogProps): ReactElement {
  const api = client ?? getDefaultClient();
  const [projectId, setProjectId] = useState(String(task.project_id));
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description ?? '');
  const [priority, setPriority] = useState<Priority>(task.priority);
  const [autoCommit, setAutoCommit] = useState(task.auto_commit_push === 1);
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
      const saved = await api.updateTask(task.public_id, {
        project_id: Number(projectId),
        title: trimmedTitle,
        // 空描述 = 清空（null 语义保留，区别于「未传该键」）
        description: description.trim() || null,
        priority,
        auto_commit_push: autoCommit,
      });
      onSaved(saved);
    } catch (err) {
      setServerError(err instanceof ApiError ? editErrorText(err.code) : 'update_failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal testId="edit-task-dialog" title="编辑任务" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} className="task-form" data-testid="edit-task-form" noValidate>
        <label htmlFor="et-project">项目</label>
        <select id="et-project" data-testid="edit-project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          <option value="">选择项目…</option>
          {projects.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.name}
            </option>
          ))}
        </select>
        <span className="field-hint">任务归属的项目：任务将在该项目的仓库目录内执行</span>

        <label htmlFor="et-title">标题</label>
        <input id="et-title" data-testid="edit-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={500} />
        <span className="field-hint">一句话说明任务内容，展示于看板便签与通知列表</span>

        <label htmlFor="et-description">描述</label>
        <textarea
          id="et-description"
          data-testid="edit-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={4}
          placeholder="任务工作内容（图片附件不可编辑，可在描述中补充说明）"
        />
        <span className="field-hint">Agent 要执行的具体工作内容，描述越明确执行越准确</span>

        <span className="field-label" id="et-priority-label">
          优先级
        </span>
        <div className="seg-group" role="radiogroup" aria-labelledby="et-priority-label" data-testid="edit-priority">
          {PRIORITIES.map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={priority === p}
              data-testid={`edit-priority-${p}`}
              onClick={() => setPriority(p)}
            >
              {PRIORITY_LABELS[p]}
            </button>
          ))}
        </div>
        <span className="field-hint">任务紧急程度，影响处理顺序与便签标记</span>

        <label className="check-label" htmlFor="et-autocommit">
          <input
            id="et-autocommit"
            data-testid="edit-autocommit"
            type="checkbox"
            checked={autoCommit}
            onChange={(e) => setAutoCommit(e.target.checked)}
          />
          自动提交推送
        </label>
        <span className="field-hint">勾选后 Agent 执行完成自动提交并推送代码变更；不勾选则仅回传 diff 不入库</span>

        {formError ? (
          <p role="alert" className="form-error">
            {formError}
          </p>
        ) : null}
        {serverError ? (
          <p role="alert" className="form-error server-error" data-testid="edit-task-error">
            {serverError}
          </p>
        ) : null}

        <div className="form-actions">
          <button type="button" onClick={onClose}>
            <Icon name="x" />
            取消
          </button>
          <button type="submit" data-testid="task-edit-submit" disabled={busy}>
            <Icon name="check" />
            保存
          </button>
        </div>
      </form>
    </Modal>
  );
}