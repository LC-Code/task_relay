import { useState, type FormEvent, type ReactElement } from 'react';
import { Modal } from './Modal';
import { Select } from './Select';
import { Icon } from './Icon';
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
  // T-131 所属项目（本地路径回退链末位展示源）
  const project = projects.find((p) => p.id === agent.project_id);
  const [name, setName] = useState(agent.name);
  const [projectId, setProjectId] = useState(String(agent.project_id));
  const [description, setDescription] = useState(agent.description ?? '');
  const [location, setLocation] = useState(agent.location ?? '');
  const [concurrency, setConcurrency] = useState(String(agent.max_concurrency));
  const [workdir, setWorkdir] = useState(agent.workdir ?? '');
  /** T-131 本地仓库路径 Web 覆盖（优先于 agent 自报值；空 = 清除覆盖回落自报/项目回退链） */
  const [repoPathOverride, setRepoPathOverride] = useState(agent.repo_path ?? '');
  const [recloneBusy, setRecloneBusy] = useState(false);
  const [recloneMsg, setRecloneMsg] = useState<string | null>(null);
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
        // T-131 覆盖优先；空 = 清除覆盖（回落自报 ?? 项目回退链）
        repo_path: repoPathOverride.trim() || null,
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
        <span className="field-hint">Agent 展示名称，用于区分多台执行机器</span>
        <label htmlFor="ag-edit-project">项目</label>
        <Select
          selectId="ag-edit-project"
          testId="agent-edit-project"
          value={projectId}
          options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
          onChange={setProjectId}
        />
        <span className="field-hint">Agent 所属项目：任务按项目匹配派发给它</span>
        <label htmlFor="ag-edit-description">描述（可选）</label>
        <input
          id="ag-edit-description"
          data-testid="agent-edit-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={2000}
        />
        <span className="field-hint">机器用途或环境备注，便于团队识别；可留空</span>
        <label htmlFor="ag-edit-location">位置（可选）</label>
        <input id="ag-edit-location" data-testid="agent-edit-location" value={location} onChange={(e) => setLocation(e.target.value)} maxLength={100} />
        <span className="field-hint">机器所在物理位置（如「工位 A」）；可留空</span>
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
        <span className="field-hint">该 Agent 可同时执行的任务数：越大吞吐越高、机器负载越大</span>
        <label htmlFor="ag-edit-repo-path">本地仓库路径（Web 覆盖）</label>
        <input
          id="ag-edit-repo-path"
          data-testid="agent-edit-repo-path"
          value={repoPathOverride}
          onChange={(e) => setRepoPathOverride(e.target.value)}
          maxLength={4096}
          placeholder={agent.repo_path_self ?? '缺省回落 agent 自报 / 项目回退'}
        />
        <span className="field-hint" data-testid="agent-repo-path-effective">
          有效值：{repoPathOverride.trim() || agent.repo_path_self || project?.repo_path || '未配置（派发将报错）'}（
          {repoPathOverride.trim() ? 'Web 覆盖' : agent.repo_path_self ? 'agent 自报' : project?.repo_path ? '项目回退' : '缺失'}）
        </span>
        {agent.repo_path_warnings && agent.repo_path_warnings.length > 0 ? (
          <ul className="field-hint" data-testid="agent-repo-path-warnings">
            {agent.repo_path_warnings.map((w) => (
              <li key={w}>警告：{w}</li>
            ))}
          </ul>
        ) : null}
        <div className="form-actions">
          <button
            type="button"
            data-testid="agent-reclone"
            disabled={recloneBusy || agent.status !== 'online'}
            onClick={() => {
              setRecloneBusy(true);
              setRecloneMsg(null);
              client
                .recloneAgent(agent.id)
                .then(() => setRecloneMsg('已下发重 clone 指令（agent 幂等 ensureRepo：缺失 clone、已在跳过）'))
                .catch((err: unknown) => setRecloneMsg(err instanceof ApiError ? err.code : 'reclone_failed'))
                .finally(() => setRecloneBusy(false));
            }}
          >
            <Icon name="rotate-ccw" />
            重新 clone
          </button>
        </div>
        {recloneMsg ? (
          <span className="field-hint" data-testid="agent-reclone-msg">
            {recloneMsg}
          </span>
        ) : null}
        <label htmlFor="ag-edit-workdir">默认工作目录（安装器据此生成 config）</label>
        <input
          id="ag-edit-workdir"
          data-testid="agent-edit-workdir"
          value={workdir}
          onChange={(e) => setWorkdir(e.target.value)}
          maxLength={4096}
          placeholder="如 /srv/repos/proj"
        />
        <span className="field-hint">目标机上的仓库工作目录，即任务执行的白名单根目录</span>
        <label htmlFor="ag-edit-permission">权限模式</label>
        <Select
          selectId="ag-edit-permission"
          testId="agent-edit-permission"
          value={permissionMode}
          options={[
            { value: 'bypass', label: 'bypass' },
            { value: 'dontAsk', label: 'dontAsk' },
            { value: 'acceptEdits', label: 'acceptEdits' },
          ]}
          onChange={(v) => setPermissionMode(v as 'bypass' | 'dontAsk' | 'acceptEdits')}
        />
        <span className="field-hint">
          Claude Code 权限模式：bypass=自动批准全部操作（非沙箱，谨慎使用）；acceptEdits=自动批准文件编辑；dontAsk=默认模式；任务帧可临时覆盖
        </span>
        <details className="edit-advanced">
          <summary>高级（中枢加密存储；安装器 --src 模式拉取生成 config/env/settings）</summary>
          <label htmlFor="ag-edit-env">环境变量（每行 KEY=VALUE，如 ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL）</label>
          <textarea id="ag-edit-env" data-testid="agent-edit-env" value={envText} onChange={(e) => setEnvText(e.target.value)} rows={3} />
          <span className="field-hint">透传给 Agent 进程的环境变量（模型 API Key/网关地址等）；中枢侧加密存储</span>
          <label htmlFor="ag-edit-settings">自定义 Claude 配置（JSON）</label>
          <textarea id="ag-edit-settings" data-testid="agent-edit-settings" value={settingsText} onChange={(e) => setSettingsText(e.target.value)} rows={3} />
          <span className="field-hint">自定义 Claude Code 配置（模型接入/权限规则等 JSON），写入 Agent 执行环境</span>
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