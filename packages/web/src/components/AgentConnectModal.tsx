import { useEffect, useState, type ReactElement } from 'react';
import { Icon } from './Icon';
import { Modal } from './Modal';
import { useCopyFeedback } from '../clipboard';
import { useAuth } from '../state/auth';
import { buildConnectPrompt, hubHttpBase } from '../connectPrompt';
import type { Agent } from '../api/types';

export interface AgentConnectModalProps {
  agent: Agent;
  /** 本会话一次性 Key（新创建/重置后预填）；旧 agent 为空（服务器仅存哈希，不可恢复） */
  initialToken?: string;
  /** 默认工作目录：取所属项目的目录路径（repo_path） */
  defaultWorkdir?: string;
  onClose: () => void;
}

/**
 * Agent 接入命令组装弹窗：host / project-id 自动填充，Agent Key 粘贴生效
 * （会话内新建/重置的 agent 预填），整条命令一键复制，避免手工拼装出错。
 */
export function AgentConnectModal({ agent, initialToken = '', defaultWorkdir, onClose }: AgentConnectModalProps): ReactElement {
  const [host, setHost] = useState(() => window.location.host);
  const [key, setKey] = useState(initialToken);
  const [workdir, setWorkdir] = useState(defaultWorkdir || '/home/u/proj');
  const { state: copyState, run: runCopy } = useCopyFeedback();
  const { state: promptState, run: runPromptCopy } = useCopyFeedback();
  const { client } = useAuth();
  const [keyUnavailable, setKeyUnavailable] = useState(false);

  // 无会话内 Key 时向 hub 取回加密落库的 Key（自动带入，免粘贴）
  useEffect(() => {
    if (initialToken) return;
    let cancelled = false;
    client
      .getAgentToken(agent.id)
      .then((t) => {
        if (!cancelled) setKey(t);
      })
      .catch(() => {
        if (!cancelled) setKeyUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, [agent.id, client, initialToken]);

  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const http = hubHttpBase(window.location.protocol, host);
  const command = [
    `curl -fsSL -H "Authorization: Bearer ${key}" ${http}/install.mjs -o /tmp/agent-install.mjs`,
    `node /tmp/agent-install.mjs --src ${http} \\`,
    `    --hub ${scheme}://${host} \\`,
    `    --token ${key} \\`,
    `    --project-id ${agent.project_id} \\`,
    `    --workdir ${workdir}`,
  ].join('\n');

  const promptText = buildConnectPrompt({
    token: key,
    httpBase: http,
    wsUrl: `${scheme}://${host}`,
    projectId: agent.project_id,
    workdir,
    agentId: agent.id,
    agentName: agent.name,
  });

  return (
    <Modal testId="agent-connect-modal" title={`Agent 接入命令 · ${agent.name}`} onClose={onClose}>
      <label htmlFor="connect-host">Hub 地址（host:port）</label>
      <input id="connect-host" data-testid="agent-connect-host" value={host} onChange={(e) => setHost(e.target.value)} />
      <span className="field-hint">Hub 服务地址，已按当前浏览器访问地址自动填充</span>
      <label htmlFor="connect-key">
        Agent Key{initialToken ? '（已预填本会话 Key）' : keyUnavailable ? '（不可恢复，可手动粘贴）' : '（已自动带入，可修改）'}
      </label>
      <input id="connect-key" data-testid="agent-connect-key" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" />
      <span className="field-hint">目标机 Agent 连接中枢的身份凭证，安装命令用它鉴权下载；遗失用列表「重置」轮换</span>
      {keyUnavailable ? (
        <p className="copy-fail-hint">该 Agent 的 Key 无法取回（加密存储上线前创建）：可手动粘贴，或在列表用「重置」轮换后自动带入。</p>
      ) : null}
      <label htmlFor="connect-workdir">目标机工作目录{defaultWorkdir ? '（默认项目目录路径）' : ''}</label>
      <input id="connect-workdir" data-testid="agent-connect-workdir" value={workdir} onChange={(e) => setWorkdir(e.target.value)} />
      <span className="field-hint">Agent 执行任务时只能在该目录内读写代码（执行白名单根目录）</span>

      <span className="field-hint">以下两条命令由上方参数自动组装：复制到目标机执行即完成安装与自启</span>
      <pre className="connect-command">
        <code data-testid="agent-connect-command">{command}</code>
      </pre>
      <div className="form-actions">
        <button type="button" data-testid="agent-connect-copy" onClick={() => void runCopy(command)}>
          {copyState === 'ok' ? <Icon name="check" /> : copyState === 'fail' ? <Icon name="copy-x" /> : <Icon name="copy" />}
          {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制命令'}
        </button>
        <button
          type="button"
          data-testid="agent-connect-prompt-copy"
          disabled={!key}
          onClick={() => void runPromptCopy(promptText)}
        >
          {promptState === 'ok' ? <Icon name="check" /> : promptState === 'fail' ? <Icon name="copy-x" /> : <Icon name="copy" />}
          {promptState === 'ok' ? '已复制提示词' : promptState === 'fail' ? '复制失败' : '复制接入提示词'}
        </button>
      </div>
      <div className="prompt-preview" data-testid="agent-connect-prompt-preview">
        <h3 className="prompt-preview-title">接入提示词（随上方参数实时生成）</h3>
        <pre>
          <code data-testid="agent-connect-prompt-text">{promptText}</code>
        </pre>
      </div>
      <p className="hint">
        {key
          ? '接入提示词可粘进目标机 Claude Code 会话，由 Agent 自行下载安装、验证并回报；Linux 需建专用用户+systemd 时命令前加 sudo。'
          : '取回/粘贴 Agent Key 后方可生成接入提示词（Agent 自接入需 Key 鉴权下载）。'}
      </p>
      {copyState === 'fail' ? <p className="copy-fail-hint">自动复制失败（非 HTTPS/localhost 上下文）：请手动选择命令复制。</p> : null}
      <p className="hint">--project-id 已按该 Agent 所属项目自动填充（project#{agent.project_id}）；参数说明见列表下方接入指导。</p>
    </Modal>
  );
}