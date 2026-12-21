import { type ReactElement } from 'react';
import { STATUS_LABELS } from '../constants';
import { formatDateTime } from '../format';
import { navigate } from '../router';
import type { TaskChainNode } from '../api/types';

export interface TaskChainProps {
  /** hub 返回的 followup_of 谱系（祖先 → 当前 → 后代）；≤1 节点不渲染 */
  chain: TaskChainNode[];
  /** 当前任务 public_id（高亮 + 「当前」标记，不可点击自跳） */
  currentPublicId: string;
}

interface ChainItemProps {
  node: TaskChainNode;
  childrenOf: Map<string, TaskChainNode[]>;
  currentPublicId: string;
}

/** 链条节点（递归树）：编号 + 标题 + 状态徽章（状态色区分）；子链缩进挂左侧虚线 */
function ChainItem({ node, childrenOf, currentPublicId }: ChainItemProps): ReactElement {
  const isCurrent = node.public_id === currentPublicId;
  const kids = childrenOf.get(node.public_id) ?? [];
  return (
    <li className="chain-item" data-testid={`chain-item-${node.public_id}`}>
      <button
        type="button"
        className={`chain-node${isCurrent ? ' chain-node-current' : ''}`}
        data-testid={`chain-node-${node.public_id}`}
        title={`创建于 ${formatDateTime(node.created_at)}`}
        onClick={() => {
          if (!isCurrent) navigate(`#/task/${node.public_id}`);
        }}
      >
        <span className="task-pid">{node.public_id}</span>
        <span className="chain-node-title">{node.title}</span>
        <span className={`status-badge status-${node.status}`}>{STATUS_LABELS[node.status]}</span>
        {isCurrent ? (
          <span className="chain-current-mark" data-testid="chain-current">
            当前
          </span>
        ) : null}
      </button>
      {kids.length > 0 ? (
        <ul className="chain-children" data-testid={`chain-children-${node.public_id}`}>
          {kids.map((kid) => (
            <ChainItem key={kid.public_id} node={kid} childrenOf={childrenOf} currentPublicId={currentPublicId} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * 任务链条（前置任务追溯）：把详情的 chain（followup_of 谱系）渲染为树——
 * 根 = 链头（源任务为 null/悬空引用），当前任务高亮标「当前」，其余节点点击跳转详情。
 * 链仅当前任务自身（无谱系）时不渲染。
 */
export function TaskChain({ chain, currentPublicId }: TaskChainProps): ReactElement | null {
  if (chain.length <= 1) return null;
  const ids = new Set(chain.map((n) => n.public_id));
  const childrenOf = new Map<string, TaskChainNode[]>();
  const roots: TaskChainNode[] = [];
  for (const node of chain) {
    if (node.followup_of !== null && ids.has(node.followup_of)) {
      const list = childrenOf.get(node.followup_of) ?? [];
      list.push(node);
      childrenOf.set(node.followup_of, list);
    } else {
      roots.push(node);
    }
  }
  return (
    <section className="task-chain" data-testid="task-chain" role="region" aria-label="任务链条">
      <h3>任务链条</h3>
      <ul className="chain-list">
        {roots.map((node) => (
          <ChainItem key={node.public_id} node={node} childrenOf={childrenOf} currentPublicId={currentPublicId} />
        ))}
      </ul>
    </section>
  );
}