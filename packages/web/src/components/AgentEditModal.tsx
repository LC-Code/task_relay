import { useState, type FormEvent, type ReactElement } from 'react';
import { Modal } from './Modal';
import { ApiError } from '../api/client';
import { useAuth } from '../state/auth';
import type { Agent, Project } from '../api/types';

export interface AgentEditModalProps {
  agent: Agent;
  projects: Project[];
  /** 保存成功后回调（列表刷新） */
  onDone: () => void;
  onClose: () => void;
}

const CONCURRENCY_MIN = 1;
const CONCURRENCY_MAX = 8;

/** Agent 编辑弹窗：name/project/描述/位置/并发数（hub PATCH 白名单字段） */
export function AgentEditModal({ agent, projects, onDone, onClose }: AgentEditModalProps): ReactElement {
  const { client } = useAuth();
  const [name, setName] = useState(agent.name);
  const [projectId, setProjectId] = useState(String(agent.project_id));
  const [description, setDescription] = useState(agent.description ?? '');
  const [location, setLocation] = useState(agent.location ?? '');
  const [concurrency, setConcurrency] = useState(String(agent.max_concurrency));
  const [workdir, setWorkdir] = useState(agent.workdir ?? '');
  const [permissionMode, setPermissionMode] = useState<'bypass' | 'dontAsk' | 'acceptEdits'>(agent.permission_mode ?? 'bypass');
  const [envText, setEnvText] = useState('');
  const [settingsText, setSettingsText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('请填写 Agent 名称');
      return;
    }
    const mc = Number(concurrency);
    if (!Number.isInteger(mc) || mc < CONCURRENCY_MIN || mc > CONCURRENCY_MAX) {
      setError(`并发数须为 ${CONCURRENCY_MIN}-${CONCURRENCY_MAX} 的整数`);
      return;
    }
    const env: Record<string, string> = {};
    for (const line of envText.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq <= 0) {
        setError('env 格式不正确（每行 KEY=VALUE）');
        return;
      }
      env[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
    let settings: Record<string, unknown> | undefined;
    if (settingsText.trim()) {
      try {
        settings = JSON.parse(settingsText) as Record<string, unknown>;
      } catch {
        setError('settings 不是有效 JSON');
        return;
      }
      if (typeof settings !== 'object' || settings === null) {
        setError('settings 须为 JSON 对象');
        return;
      }
    }
    setBusy(true);
    try {
      await client.updateAgent(agent.id, {
        name: name.trim(),
        project_id: Number(projectId),
        description: description.trim() || null,
        location: location.trim() || null,
        max_concurrency: mc,
      });
      await client.updateAgentInstallConfig(agent.id, {
        workdir: workdir.trim() || null,
        permission_mode: permissionMode,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(settings ? { settings } : {}),
      });
      onDone();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'update_failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal testId="agent-edit-modal" title={`编辑 Agent「${agent.name}」`} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <label htmlFor="ag-edit-name">名称</label>
        <input id="ag-edit-name" data-testid="agent-edit-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
        <label htmlFor="ag-edit-project">项目</label>
        <select id="ag-edit-project" data-testid="agent-edit-project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          {projects.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.name}
            </option>
          ))}
        </select>
        <label htmlFor="ag-edit-description">描述（可选）</label>
        <input
          id="ag-edit-description"
          data-testid="agent-edit-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={2000}
        />
        <label htmlFor="ag-edit-location">位置（可选）</label>
        <input id="ag-edit-location" data-testid="agent-edit-location" value={location} onChange={(e) => setLocation(e.target.value)} maxLength={100} />
        <label htmlFor="ag-edit-concurrency">最大并发（1-8）</label>
        <input
          id="ag-edit-concurrency"
          data-testid="agent-edit-concurrency"
          type="number"
          min={CONCURRENCY_MIN}
          max={CONCURRENCY_MAX}
          value={concurrency}
          onChange={(e) => setConcurrency(e.target.value)}
        />
        <label htmlFor="ag-edit-workdir">默认工作目录（安装器据此生成 config）</label>
        <input
          id="ag-edit-workdir"
          data-testid="agent-edit-workdir"
          value={workdir}
          onChange={(e) => setWorkdir(e.target.value)}
          maxLength={4096}
          placeholder="如 /srv/repos/proj"
        />
        <label htmlFor="ag-edit-permission">权限模式</label>
        <select
          id="ag-edit-permission"
          data-testid="agent-edit-permission"
          value={permissionMode}
          onChange={(e) => setPermissionMode(e.target.value as 'bypass' | 'dontAsk' | 'acceptEdits')}
        >
          <option value="bypass">bypass</option>
          <option value="dontAsk">dontAsk</option>
          <option value="acceptEdits">acceptEdits</option>
        </select>
        <details className="edit-advanced">
          <summary>高级（中枢加密存储；安装器 --src 模式拉取生成 config/env/settings）</summary>
          <label htmlFor="ag-edit-env">环境变量（每行 KEY=VALUE，如 ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL）</label>
          <textarea id="ag-edit-env" data-testid="agent-edit-env" value={envText} onChange={(e) => setEnvText(e.target.value)} rows={3} />
          <label htmlFor="ag-edit-settings">自定义 Claude 配置（JSON）</label>
          <textarea id="ag-edit-settings" data-testid="agent-edit-settings" value={settingsText} onChange={(e) => setSettingsText(e.target.value)} rows={3} />
        </details>
        {error ? (
          <p role="alert" className="form-error">
            {error}
          </p>
        ) : null}
        <div className="form-actions">
          <button type="button" onClick={onClose}>
            取消
          </button>
          <button type="submit" data-testid="agent-edit-submit" disabled={busy}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    </Modal>
  );
}