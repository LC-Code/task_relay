import type { ReactElement } from 'react';
import { navigate } from '../router';
import type { ChatSessionTaskRef } from '../api/types';

export interface ChatSessionChainProps {
  /** 绑定任务谱系（祖先→绑定→后代）：ChatSession.task_chain；长度 <2 不渲染（无链条语义） */
  chain: ChatSessionTaskRef[];
  /** 当前绑定任务编号：高亮 + 「当前」标记；其余节点可点跳任务详情 */
  currentPublicId?: string | null;
}

/** 会话头接续链条（T-80；T-120 谱系升级）：绑定任务的 followup_of 谱系可视化——绑定任务高亮标「当前」，
 *  其余节点可点跳任务详情；超 3 个折叠为「…」（悬停展示被折叠的完整编号序列；绑定任务即使被折叠区间
 *  覆盖也拉回可见区——会话锚点不可丢）。
 *  会话中心详情头（PC 右上角 / 移动端顶栏）使用；单节点会话不渲染（沿用既有单任务链接） */
export function ChatSessionChain({ chain, currentPublicId }: ChatSessionChainProps): ReactElement | null {
  if (chain.length < 2) return null;
  // 超过 3 个：留最新 2 个可见，更早的折叠为「…」（title 展开全序列）；
  // 绑定任务（currentPublicId）若落在折叠区间则拉回可见区（谱系序保持）
  const overflow = chain.length > 3;
  let shown = chain;
  let hidden: ChatSessionTaskRef[] = [];
  if (overflow) {
    const keep = new Set(chain.slice(chain.length - 2).map((r) => r.public_id));
    if (currentPublicId !== null && currentPublicId !== undefined) keep.add(currentPublicId);
    shown = chain.filter((r) => keep.has(r.public_id));
    hidden = chain.filter((r) => !keep.has(r.public_id));
  }
  // T-120 谱系语义：当前 = 绑定任务（currentPublicId）——谱系含后代时链尾不再是绑定任务；
  // currentPublicId 缺省（旧 hub DTO）回退链尾
  const currentId = currentPublicId ?? chain[chain.length - 1].public_id;
  return (
    <span className="chat-chain" data-testid="chat-chain" aria-label="会话接续链条">
      {hidden.length > 0 ? (
        <span className="chat-chain-ellipsis" title={`更早接续：${hidden.map((r) => r.public_id).join(' → ')}`}>
          …
        </span>
      ) : null}
      {shown.map((ref, i) => {
        const isCurrent = ref.public_id === currentId;
        const label = isCurrent && ref.public_id === currentPublicId ? `${ref.public_id}（当前绑定任务）` : `查看任务 ${ref.public_id}`;
        return (
          <span key={ref.public_id} className="chat-chain-seg">
            {i > 0 || hidden.length > 0 ? <span className="chain-link" aria-hidden="true" /> : null}
            <button
              type="button"
              className={isCurrent ? 'chat-chain-chip current' : 'chat-chain-chip'}
              data-testid={`chat-chain-chip-${ref.public_id}`}
              data-status={ref.status}
              title={label}
              onClick={() => navigate(`#/task/${ref.public_id}`)}
            >
              {ref.public_id}
              {isCurrent ? (
                <span className="chain-current-mark" data-testid="chat-chain-current">
                  当前
                </span>
              ) : null}
            </button>
          </span>
        );
      })}
    </span>
  );
}
