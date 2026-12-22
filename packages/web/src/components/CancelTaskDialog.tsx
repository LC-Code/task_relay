import { useState, type ReactElement } from 'react';
import { type TaskStatus } from '@taskrelay/shared';
import { Modal } from './Modal';
import type { Agent, Task } from '../api/types';

/**
 * 取消任务确认框（docs/agent-upgrade.md §9 看板「取消并回滚」；看板便签与任务详情页共用）。
 *
 * - running / waiting_confirm：附「同时回滚本次任务的更改」复选框——Agent 中断执行器后以执行前
 *   基线树恢复工作区，执行期间已推送的提交被 revert（绝不改写历史）。仅当任务 agent 声明
 *   'upgrade' 能力（caps）时可用；旧 agent（无 caps）隐藏复选框并提示版本过旧。
 * - pending / assigned：未执行无更改，普通取消（无复选框）。
 *
 * 入口 intent（tp- 契约适配：详情页「取消任务」主按钮钉死即时普通取消，回滚走独立入口）：
 * - 'rollback'（详情页「取消并回滚」按钮）：复选框缺省勾选，按钮语义即取消+回滚；
 * - 'cancel'（看板便签「取消」动作）：复选框缺省不勾，确认框为普通取消的确认步骤。
 */

/** 回滚复选框可见状态集（§9：仅 running / waiting_confirm；pending/assigned 未执行无更改） */
export const ROLLBACK_ELIGIBLE_STATUSES: readonly TaskStatus[] = ['running', 'waiting_confirm'];

/** 任务的 agent 是否支持取消回滚（caps 含 'upgrade'；agent 缺失/悬空 → 不支持） */
export function taskRollbackSupported(task: Task, agents: Agent[]): boolean {
  if (!ROLLBACK_ELIGIBLE_STATUSES.includes(task.status)) return false;
  if (task.agent_id === null) return false;
  const agent = agents.find((a) => a.id === task.agent_id);
  return (agent?.caps ?? []).includes('upgrade');
}

export interface CancelTaskDialogProps {
  task: Task;
  /** 任务所属 agent 的全部声明（caps 判定用；来自 agents 列表） */
  agents: Agent[];
  /** 入口意图：'rollback' = 回滚入口（缺省勾选）；'cancel' = 取消确认（缺省不勾） */
  intent?: 'rollback' | 'cancel';
  onConfirm: (rollback: boolean) => Promise<void> | void;
  onClose: () => void;
}

export function CancelTaskDialog({ task, agents, intent = 'cancel', onConfirm, onClose }: CancelTaskDialogProps): ReactElement {
  const eligible = ROLLBACK_ELIGIBLE_STATUSES.includes(task.status);
  const supported = taskRollbackSupported(task, agents);
  const canRollback = eligible && supported;
  const [rollback, setRollback] = useState(intent === 'rollback' && canRollback);
  const [busy, setBusy] = useState(false);

  const confirm = async (): Promise<void> => {
    setBusy(true);
    try {
      await onConfirm(canRollback && rollback);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      testId={intent === 'rollback' ? 'cancel-rollback-dialog' : 'cancel-task-dialog'}
      title={intent === 'rollback' ? `取消并回滚 ${task.public_id}` : `取消任务 ${task.public_id}`}
      onClose={onClose}
    >
      <p data-testid="cancel-dialog-warn">
        取消后任务终止并置为「已取消」，不可恢复执行（可重新排队新建接续）。
        {canRollback ? ' 勾选回滚将同时把目标工作区恢复到本次任务执行前的状态。' : ''}
      </p>
      {canRollback ? (
        <label className="checkbox-row" data-testid="cancel-rollback-row">
          <input
            type="checkbox"
            data-testid="cancel-rollback-checkbox"
            checked={rollback}
            disabled={busy}
            onChange={(e) => setRollback(e.target.checked)}
          />
          同时回滚本次任务的更改
        </label>
      ) : null}
      {eligible && !supported ? (
        <p className="field-hint" data-testid="cancel-rollback-unsupported">
          Agent 版本过旧，不支持回滚（需升级后获得回滚能力）；本次将仅取消任务，工作区更改保留。
        </p>
      ) : null}
      {canRollback ? (
        <p className="field-hint" data-testid="cancel-rollback-hint">
          回滚语义：工作区恢复至执行前基线快照（.taskrelay/ 内部工件保留）；执行期间已推送到远端的提交将被
          revert 后 push（不改写历史）；仅本地提交直接 reset。回滚结果写入任务时间线。
        </p>
      ) : null}
      <div className="form-actions">
        <button type="button" onClick={onClose} disabled={busy}>
          返回
        </button>
        <button type="button" data-testid="cancel-dialog-confirm" disabled={busy} onClick={() => void confirm()}>
          {canRollback && rollback ? '取消并回滚' : '确认取消'}
        </button>
      </div>
    </Modal>
  );
}