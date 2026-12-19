import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { ApiError } from '../api/client';
import { formatDateTime } from '../format';
import { useAuth } from '../state/auth';
import { Modal } from '../components/Modal';
import { TokenReveal } from '../components/TokenReveal';
import type { Agent, Project } from '../api/types';

/**
 * Agent 管理：创建（一次性 token 展示，不持久化）+ 列表（掩码/在线/last_seen/done_count）
 * + 删除（确认提示 running/waiting_confirm/assigned → interrupted，与后端 DELETE 语义一致）。
 */
export function AgentsPage(): ReactElement {
  const { client } = useAuth();
  const [projects, setProjects] = useState<Project[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [description, setDescription] = useState('');
  const [location, setLocation] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Agent | null>(null);

  const load = useCallback(() => {
    Promise.all([client.listProjects(), client.listAgents()])
      .then(([p, a]) => {
        setProjects(p);
        setAgents(a);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err.code : 'load_failed'));
  }, [client]);

  useEffect(() => {
    load();
  }, [load]);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) {
      setFormError('请填写 Agent 名称');
      return;
    }
    if (!projectId) {
      setFormError('请选择项目');
      return;
    }
    try {
      const res = await client.createAgent({
        name: name.trim(),
        project_id: Number(projectId),
        description: description.trim() || undefined,
        location: location.trim() || undefined,
      });
      // token 仅存内存：刷新/关闭后不可再得（Hub 不存可逆副本）
      setCreatedToken(res.token);
      setName('');
      setDescription('');
      setLocation('');
      load();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.code : 'create_failed');
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    try {
      await client.deleteAgent(deleteTarget.id);
      setDeleteTarget(null);
      load();
    } catch (err) {
      setDeleteTarget(null);
      setError(err instanceof ApiError ? err.code : 'delete_failed');
    }
  };

  return (
    <div className="agents-page" data-testid="agents-page">
      <h1>Agents</h1>
      {error ? (
        <p role="alert" className="form-error">
          加载失败：{error}
        </p>
      ) : null}

      {createdToken ? <TokenReveal token={createdToken} onDismiss={() => setCreatedToken(null)} /> : null}

      <form className="agent-form" onSubmit={(e) => void submit(e)} noValidate>
        <h2>创建 Agent</h2>
        <label htmlFor="ag-name">名称</label>
        <input id="ag-name" data-testid="agent-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
        <label htmlFor="ag-project">项目</label>
        <select id="ag-project" data-testid="agent-project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          <option value="">选择项目…</option>
          {projects.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.name}
            </option>
          ))}
        </select>
        <label htmlFor="ag-description">描述（可选）</label>
        <input id="ag-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
        <label htmlFor="ag-location">位置（可选）</label>
        <input id="ag-location" value={location} onChange={(e) => setLocation(e.target.value)} maxLength={100} />
        {formError ? (
          <p role="alert" className="form-error">
            {formError}
          </p>
        ) : null}
        <button type="submit" data-testid="agent-create-submit">
          创建
        </button>
      </form>

      <table className="agents-list" data-testid="agents-list">
        <thead>
          <tr>
            <th>名称</th>
            <th>Key 掩码</th>
            <th>状态</th>
            <th>最近在线</th>
            <th>完成数</th>
            <th>项目</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {agents.map((a) => (
            <tr key={a.id} data-testid={`agent-row-${a.id}`}>
              <td>{a.name}</td>
              <td>
                <code>{a.key_mask}</code>
              </td>
              <td>{a.status === 'online' ? '在线' : '离线'}</td>
              <td>{formatDateTime(a.last_seen_at)}</td>
              <td>{a.done_count}</td>
              <td>{projects.find((p) => p.id === a.project_id)?.name ?? `project#${a.project_id}`}</td>
              <td>
                <button type="button" data-testid={`agent-delete-${a.id}`} onClick={() => setDeleteTarget(a)}>
                  删除
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {deleteTarget ? (
        <Modal testId="agent-delete-confirm" title={`删除 Agent「${deleteTarget.name}」`} onClose={() => setDeleteTarget(null)}>
          <p>删除后，该 Agent 上运行中/待确认/已派发（running / waiting_confirm / assigned）的任务将被置为 interrupted。确认删除？</p>
          <div className="form-actions">
            <button type="button" onClick={() => setDeleteTarget(null)}>
              取消
            </button>
            <button type="button" data-testid="agent-delete-confirm-yes" onClick={() => void confirmDelete()}>
              确认删除
            </button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}