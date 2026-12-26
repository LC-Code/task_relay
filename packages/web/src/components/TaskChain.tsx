import { useEffect, useRef, useState, type ReactElement, type RefObject } from 'react';
import { Icon } from './Icon';
import { STATUS_LABELS } from '../constants';
import { formatDateTime } from '../format';
import { navigate } from '../router';
import type { TaskChainNode } from '../api/types';

/** 折叠态可见节点数上限：超出部分收进「+N 后续」（固定头部一行高的关键） */
const COLLAPSED_VISIBLE = 4;

export interface TaskChainProps {
  /** hub 返回的 followup_of 谱系（祖先 → 当前 → 后代）；≤1 节点不渲染 */
  chain: TaskChainNode[];
  /** 当前任务 public_id（高亮 + 「当前」标记，不可点击自跳） */
  currentPublicId: string;
  /** 固定头部折叠形态（T-67 布局改版）：默认收起为一行谱系摘要（pid → pid · +N 后续），
   *  点击展开完整谱系带、再点收起；缺省 false = 常展开（页内滚动流旧形态） */
  collapsible?: boolean;
}

/** 单列（同代节点纵向堆叠）：分叉不丢信息；节点边框按状态色（data-status → CSS 映射） */
function ChainColumn({
  nodes,
  currentPublicId,
  currentRef,
}: {
  nodes: TaskChainNode[];
  currentPublicId: string;
  currentRef: RefObject<HTMLButtonElement | null>;
}): ReactElement {
  return (
    <div className="chain-col">
      {nodes.map((node) => {
        const isCurrent = node.public_id === currentPublicId;
        return (
          <div key={node.public_id} className="chain-item" data-testid={`chain-item-${node.public_id}`}>
            <button
              type="button"
              ref={isCurrent ? currentRef : undefined}
              className={`chain-node${isCurrent ? ' chain-node-current' : ''}`}
              data-testid={`chain-node-${node.public_id}`}
              data-status={node.status}
              title={`创建于 ${formatDateTime(node.created_at)}`}
              onClick={() => {
                if (!isCurrent) navigate(`#/task/${node.public_id}`);
              }}
            >
              <span className="task-pid">{node.public_id}</span>
              <span className="chain-node-title" title={node.title}>
                {node.title}
              </span>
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

/** 折叠态摘要（一行）：前 COLLAPSED_VISIBLE 个 pid 以状态色点 + 细线串联（当前任务强调色），
 *  其余收进「+N 后续」；整条为展开按钮，点击见完整谱系带。 */
function ChainCollapsedSummary({ chain, currentPublicId, onExpand }: { chain: TaskChainNode[]; currentPublicId: string; onExpand: () => void }): ReactElement {
  const visible = chain.slice(0, COLLAPSED_VISIBLE);
  const hidden = chain.length - visible.length;
  return (
    <section className="task-chain task-chain-collapsed" data-testid="task-chain" role="region" aria-label="任务链条">
      <button
        type="button"
        className="chain-toggle"
        data-testid="chain-toggle"
        aria-expanded="false"
        title="展开任务链条"
        onClick={onExpand}
      >
        <Icon name="git-branch" />
        <span className="chain-summary" data-testid="chain-summary">
          {visible.map((n, i) => (
            <span key={n.public_id} className="chain-summary-item">
              {i > 0 ? <span className="chain-link" aria-hidden="true" /> : null}
              <span className="chain-dot" data-status={n.status} aria-hidden="true" />
              <span className={`task-pid${n.public_id === currentPublicId ? ' chain-summary-current' : ''}`}>{n.public_id}</span>
            </span>
          ))}
          {hidden > 0 ? <span className="chain-summary-more">+{hidden} 后续</span> : null}
        </span>
        <Icon name="chevron-down" />
      </button>
    </section>
  );
}

/**
 * 任务链条（前置任务追溯）：把详情的 chain（followup_of 谱系）渲染为**横向 pill 谱系带**——
 * 按代数（距链头跳数）分列，列内分叉节点纵向堆叠（不丢分支），列间箭头连接，
 * 整体超长横向滚动；谱系顺序 = 祖先 → 当前 → 后代。当前任务高亮标「当前」不可点，
 * 其余节点点击跳转详情。链仅当前任务自身（无谱系）时整条带不渲染。
 * T-67 起置于详情固定头部：collapsible 模式默认折叠为一行摘要，点击展开/收起。
 */
export function TaskChain({ chain, currentPublicId, collapsible = false }: TaskChainProps): ReactElement | null {
  const [expanded, setExpanded] = useState(false);
  // 展开时自动滚动定位当前节点（T-120：长链条免手动横滚）；jsdom 无 scrollIntoView → 可选调用
  const currentRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (collapsible && !expanded) return;
    currentRef.current?.scrollIntoView?.({ inline: 'center', block: 'nearest' });
  }, [expanded, collapsible]);
  if (chain.length <= 1) return null;
  if (collapsible && !expanded) {
    return <ChainCollapsedSummary chain={chain} currentPublicId={currentPublicId} onExpand={() => setExpanded(true)} />;
  }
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
    <section
      className={`task-chain${collapsible ? ' task-chain-expanded' : ''}`}
      data-testid="task-chain"
      role="region"
      aria-label="任务链条"
    >
      <div className="chain-head">
        <h3>任务链条</h3>
        {collapsible ? (
          <button
            type="button"
            className="chain-toggle"
            data-testid="chain-toggle"
            aria-expanded="true"
            title="收起任务链条"
            onClick={() => setExpanded(false)}
          >
            收起
            <Icon name="chevron-down" />
          </button>
        ) : null}
      </div>
      <div className="chain-band" data-testid="chain-band">
        {columns.map((col, i) => (
          <span key={col[0]?.public_id ?? `col-${i}`} className="chain-band-cell">
            {i > 0 ? <span className="chain-link" aria-hidden="true" /> : null}
            <ChainColumn nodes={col} currentPublicId={currentPublicId} currentRef={currentRef} />
          </span>
        ))}
      </div>
    </section>
  );
}
