import { useEffect, useState, type ReactElement } from 'react';
import { Modal } from './Modal';
import { useCopyFeedback } from '../clipboard';
import { useAuth } from '../state/auth';
import { hubHttpBase } from '../connectPrompt';
import type { Agent } from '../api/types';

export interface AgentUpgradeModalProps {
  agent: Agent;
  onClose: () => void;
}

/**
 * 手动升级命令弹窗（docs/agent-upgrade.md §10 入口 A，一期）：落后 Agent 的 --upgrade 幂等升级指令组装。
 * Key 自动取回带入（属主取回流程，同接入弹窗；旧行不可恢复 → 手动粘贴/重置轮换）。
 * 升级语义：目标机配置（~/.taskrelay）全程保留；原子 dist 换（旧代码 dist.old 可回滚）；
 * package-lock 有变才 npm ci；systemd/launchd/schtasks 自动重启，重连后 hello 上报新版本。
 */
export function AgentUpgradeModal({ agent, onClose }: AgentUpgradeModalProps): ReactElement {
  const [host, setHost] = useState(() => window.location.host);
  const [key, setKey] = useState('');
  const [keyUnavailable, setKeyUnavailable] = useState(false);
  const { state: copyState, run: runCopy } = useCopyFeedback();
  const { client } = useAuth();

  // 无会话内 Key：向 hub 取回加密落库的 Key（自动带入，免粘贴）
  useEffect(() => {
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
  }, [agent.id, client]);

  const http = hubHttpBase(window.location.protocol, host);
  const command = [
    `curl -fsSL -H "Authorization: Bearer ${key}" ${http}/install.mjs -o /tmp/agent-install.mjs`,
    `node /tmp/agent-install.mjs --upgrade --src ${http} --token ${key}`,
  ].join('\n');

  return (
    <Modal testId="agent-upgrade-modal" title={`升级 Agent · ${agent.name}`} onClose={onClose}>
      <p className="hint" data-testid="agent-upgrade-desc">
        当前版本 {agent.version ?? '未知'} 落后于 Hub 基线。复制下方命令到目标机执行即完成幂等升级：
        既有配置（config/env/settings）全程保留，旧代码保留于 dist.old 可回滚，依赖仅有变化时重装，监督器自动重启后重连上报新版本。
      </p>
      <label htmlFor="upgrade-host">Hub 地址（host:port）</label>
      <input id="upgrade-host" data-testid="agent-upgrade-host" value={host} onChange={(e) => setHost(e.target.value)} />
      <span className="field-hint">Hub 服务地址，已按当前浏览器访问地址自动填充</span>
      <label htmlFor="upgrade-key">
        Agent Key{keyUnavailable ? '（不可恢复，可手动粘贴）' : '（已自动带入，可修改）'}
      </label>
      <input id="upgrade-key" data-testid="agent-upgrade-key" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" />
      <span className="field-hint">升级包下载鉴权凭证；遗失用列表「重置」轮换后重开弹窗</span>
      {keyUnavailable ? (
        <p className="copy-fail-hint">该 Agent 的 Key 无法取回（加密存储上线前创建）：可手动粘贴，或在列表用「重置」轮换后自动带入。</p>
      ) : null}

      <pre className="connect-command">
        <code data-testid="agent-upgrade-command">{command}</code>
      </pre>
      <div className="form-actions">
        <button type="button" data-testid="agent-upgrade-copy" disabled={!key} onClick={() => void runCopy(command)}>
          {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制升级命令'}
        </button>
      </div>
      {copyState === 'fail' ? <p className="copy-fail-hint">自动复制失败（非 HTTPS/localhost 上下文）：请手动选择命令复制。</p> : null}
      <p className="hint">升级失败（校验/换包/依赖任一环节）不会破坏现有安装：旧 dist 保留于 dist.old，重跑命令幂等。</p>
    </Modal>
  );
}