import type { ReactElement } from 'react';
import { navigate } from '../router';
import type { ChatSessionTaskRef } from '../api/types';

export interface ChatSessionChainProps {
  /** 绑定任务链（祖先→链尾）：ChatSession.task_chain；长度 <2 不渲染（无链条语义） */
  chain: ChatSessionTaskRef[];
  /** 当前绑定任务编号（= 链尾）：高亮；其余历史灰化可点跳任务详情 */
  currentPublicId?: string | null;
}

/** 会话头接续链条（T-80）：历史绑定任务按 followup_of 串接的可视化——链尾=当前绑定（高亮），
 *  历史灰化可点跳任务详情；超 3 个折叠为「…」（悬停展示被折叠的完整编号序列）。
 *  会话中心详情头（PC 右上角 / 移动端顶栏）使用；单绑定会话不渲染（沿用既有单任务链接） */
export function ChatSessionChain({ chain, currentPublicId }: ChatSessionChainProps): ReactElement | null {
  if (chain.length < 2) return null;
  // 超过 3 个：只留最新 2 个可见（当前 + 前一代），更早的折叠为「…」（title 展开全序列）
  const overflow = chain.length > 3;
  const shown = overflow ? chain.slice(chain.length - 2) : chain;
  const hidden = overflow ? chain.slice(0, chain.length - 2) : [];
  const tailId = chain[chain.length - 1].public_id;
  return (
    <span className="chat-chain" data-testid="chat-chain" aria-label="会话接续链条">
      {hidden.length > 0 ? (
        <span className="chat-chain-ellipsis" title={`更早接续：${hidden.map((r) => r.public_id).join(' → ')}`}>
          …
        </span>
      ) : null}
      {shown.map((ref, i) => {
        const isCurrent = ref.public_id === tailId;
        const label = isCurrent && ref.public_id === currentPublicId ? `${ref.public_id}（当前绑定任务）` : `查看任务 ${ref.public_id}`;
        return (
          <span key={ref.public_id} className="chat-chain-seg">
            {i > 0 || hidden.length > 0 ? (
              <span className="chat-chain-arrow" aria-hidden="true">
                →
              </span>
            ) : null}
            <button
              type="button"
              className={isCurrent ? 'chat-chain-chip current' : 'chat-chain-chip'}
              data-testid={`chat-chain-chip-${ref.public_id}`}
              title={label}
              onClick={() => navigate(`#/task/${ref.public_id}`)}
            >
              {ref.public_id}
            </button>
          </span>
        );
      })}
    </span>
  );
}
