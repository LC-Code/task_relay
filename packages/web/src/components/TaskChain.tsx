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

/** 单列（同代节点纵向堆叠）：分叉不丢信息 */
function ChainColumn({ nodes, currentPublicId }: { nodes: TaskChainNode[]; currentPublicId: string }): ReactElement {
  return (
    <div className="chain-col">
      {nodes.map((node) => {
        const isCurrent = node.public_id === currentPublicId;
        return (
          <div key={node.public_id} className="chain-item" data-testid={`chain-item-${node.public_id}`}>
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
          </div>
        );
      })}
    </div>
  );
}

/**
 * 任务链条（前置任务追溯）：把详情的 chain（followup_of 谱系）渲染为**横向 pill 谱系带**——
 * 按代数（距链头跳数）分列，列内分叉节点纵向堆叠（不丢分支），列间箭头连接，
 * 整体超长横向滚动；谱系顺序 = 祖先 → 当前 → 后代。当前任务高亮标「当前」不可点，
 * 其余节点点击跳转详情。链仅当前任务自身（无谱系）时整条带不渲染。
 */
export function TaskChain({ chain, currentPublicId }: TaskChainProps): ReactElement | null {
  if (chain.length <= 1) return null;
  const byPublicId = new Map(chain.map((n) => [n.public_id, n]));
  // 代数计算：沿 followup_of 向上数跳数（祖先链在 hub 返回的 chain 内才可解析）
  const depthCache = new Map<string, number>();
  const depthOfNode = (node: TaskChainNode): number => {
    const cached = depthCache.get(node.public_id);
    if (cached !== undefined) return cached;
    let depth = 0;
    let pid: string | null = node.followup_of;
    const seen = new Set<string>([node.public_id]);
    while (pid !== null && byPublicId.has(pid) && !seen.has(pid)) {
      seen.add(pid);
      depth += 1;
      pid = (byPublicId.get(pid) as TaskChainNode).followup_of;
    }
    depthCache.set(node.public_id, depth);
    return depth;
  };
  // 按代数分列；列内保持 hub 返回顺序（祖先 → 后代稳定）
  const columns: TaskChainNode[][] = [];
  for (const node of chain) {
    const d = depthOfNode(node);
    while (columns.length <= d) columns.push([]);
    columns[d].push(node);
  }
  return (
    <section className="task-chain" data-testid="task-chain" role="region" aria-label="任务链条">
      <h3>任务链条</h3>
      <div className="chain-band" data-testid="chain-band">
        {columns.map((col, i) => (
          <span key={col[0]?.public_id ?? `col-${i}`} className="chain-band-cell">
            {i > 0 ? (
              <span className="chain-arrow" aria-hidden="true">
                →
              </span>
            ) : null}
            <ChainColumn nodes={col} currentPublicId={currentPublicId} />
          </span>
        ))}
      </div>
    </section>
  );
}
