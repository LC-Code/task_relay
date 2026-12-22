import { useEffect, useState, type ReactElement } from 'react';
import { ApiError } from '../api/client';
import { Modal } from './Modal';
import { useAuth } from '../state/auth';
import type { Agent, Task } from '../api/types';

/**
 * 强制升级确认框（docs/agent-upgrade.md §8，人工决断 + 回滚闭环）：drain 等待过久时管理员触发——
 * 列出受影响在跑/待确认任务（将被取消并回滚更改），确认后 hub 取消任务 + 下发 upgrade{force:true}；
 * agent 中断执行器 → 回滚（回滚失败中止升级，旧代码继续运行）→ 才换包重启。
 */

const ERROR_TEXT: Record<string, string> = {
  agent_offline: 'Agent 已离线（强制升级需在线连接）',
  upgrade_unsupported: 'Agent 版本过旧，不支持推送升级（请用手动升级命令）',
  nothing_to_upgrade: '版本已是最新（或高于基线），无需升级',
  baseline_unavailable: 'Hub 升级基线不可用（镜像未内置 VERSION/校验和）',
  not_found: 'Agent 不存在',
};

export interface AgentForceUpgradeModalProps {
  agent: Agent;
  onClose: () => void;
  /** 强制升级已下发（列表刷新回调） */
  onDone: () => void;
}

export function AgentForceUpgradeModal({ agent, onClose, onDone }: AgentForceUpgradeModalProps): ReactElement {
  const { client } = useAuth();
  const [affected, setAffected] = useState<Task[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 受影响任务清单：该 agent 在跑/待确认（取消 + 回滚对象；打开时拉取一次）
  useEffect(() => {
    let cancelled = false;
    client
      .listTasks()
      .then((all) => {
        if (cancelled) return;
        setAffected(all.filter((t) => t.agent_id === agent.id && (t.status === 'running' || t.status === 'waiting_confirm')));
      })
      .catch(() => {
        if (!cancelled) setAffected([]);
      });
    return () => {
      cancelled = true;
    };
  }, [agent.id, client]);

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await client.forceUpgrade(agent.id);
      onDone();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'request_failed';
      setError(ERROR_TEXT[code] ?? code);
      setBusy(false);
    }
  };

  return (
    <Modal testId="agent-force-upgrade-modal" title={`强制升级 · ${agent.name}`} onClose={onClose}>
      <p data-testid="agent-force-upgrade-warn">
        强制升级将<strong>中断该 Agent 上所有在跑工作</strong>：下列任务被取消，其执行期间的工作区更改被回滚
        （恢复至各任务执行前基线；已推送的提交 revert，不改写历史）。回滚失败时升级中止、旧代码继续运行。
      </p>
      {affected === null ? (
        <p className="hint">加载受影响任务…</p>
      ) : affected.length > 0 ? (
        <ul className="force-upgrade-tasklist" data-testid="agent-force-upgrade-affected">
          {affected.map((t) => (
            <li key={t.public_id}>
              {t.public_id} · {t.title}（{t.status === 'running' ? '执行中' : '待确认'}）
            </li>
          ))}
        </ul>
      ) : (
        <p className="hint" data-testid="agent-force-upgrade-none">
          当前无在跑/待确认任务（drain 等待的可能是聊天轮次或刚结束的任务）。
        </p>
      )}
      <p className="field-hint">
        升级流程：中断执行器 → 取消任务 → 回滚更改 → 下载校验升级包 → 原子换包（旧代码 dist.old 可回滚）→ 监督器重启 → 重连上报新版本。
        聊天会话本体在 Hub 侧，升级后对话历史零丢失、可继续提问。
      </p>
      {error ? (
        <p role="alert" className="form-error" data-testid="agent-force-upgrade-error">
          {error}
        </p>
      ) : null}
      <div className="form-actions">
        <button type="button" onClick={onClose} disabled={busy}>
          返回
        </button>
        <button type="button" data-testid="agent-force-upgrade-confirm" disabled={busy} onClick={() => void confirm()}>
          {busy ? '下发中…' : '强制升级'}
        </button>
      </div>
    </Modal>
  );
}