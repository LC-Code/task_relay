import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatSessionChain } from '../../src/components/ChatSessionChain';
import type { ChatSessionTaskRef } from '../../src/api/types';

/**
 * 会话头接续链条（T-120 升级）：谱系 ≥2 渲染链条——chip 边框跟随任务状态色（data-status）、
 * 链尾当前绑定 accent 描边 + chip 内带边框「当前」标记、代际细线连接（不再用 → 字符）；
 * 单绑定（<2）不渲染；超 3 代折叠为「…」。
 */

function ref(publicId: string, status: ChatSessionTaskRef['status'] = 'done'): ChatSessionTaskRef {
  return { public_id: publicId, status };
}

describe('ChatSessionChain（会话接续链条：状态色边框 + 当前标记）', () => {
  beforeEach(() => {
    window.location.hash = '';
  });

  it('谱系 ≥2 渲染：状态色 data-status + 链尾带边框「当前」标记 + 细线代际连接', () => {
    render(
      <ChatSessionChain
        chain={[ref('T-110', 'done'), ref('T-112', 'failed'), ref('T-119', 'pending')]}
        currentPublicId="T-119"
      />,
    );
    expect(screen.getByTestId('chat-chain-chip-T-110')).toHaveAttribute('data-status', 'done');
    expect(screen.getByTestId('chat-chain-chip-T-112')).toHaveAttribute('data-status', 'failed');
    const current = screen.getByTestId('chat-chain-chip-T-119');
    expect(current).toHaveClass('current');
    expect(current).toHaveAttribute('data-status', 'pending');
    // 当前标记带边框（chain-current-mark），置于 chip 内
    const mark = screen.getByTestId('chat-chain-current');
    expect(mark).toBeInTheDocument();
    expect(mark.className).toContain('chain-current-mark');
    expect(mark.parentElement).toBe(current);
    // 代际细线连接：2 条连接线、无 → 字符
    expect(document.querySelectorAll('.chain-link').length).toBe(2);
    expect(screen.queryByText('→')).toBeNull();
  });

  it('单绑定（谱系 <2）不渲染（无链条语义，沿用原单任务链接）', () => {
    const { container } = render(<ChatSessionChain chain={[ref('T-5')]} currentPublicId="T-5" />);
    expect(container.innerHTML).toBe('');
  });

  it('点击非当前 chip → hash 导航到该任务详情', async () => {
    const user = userEvent.setup();
    render(<ChatSessionChain chain={[ref('T-7'), ref('T-8', 'running')]} currentPublicId="T-8" />);
    await user.click(screen.getByTestId('chat-chain-chip-T-7'));
    expect(window.location.hash).toBe('#/task/T-7');
  });

  it('超 3 代折叠为「…」：仅最新两代可见，悬停展示被折叠编号序列', () => {
    render(<ChatSessionChain chain={[ref('T-3'), ref('T-4'), ref('T-5'), ref('T-6', 'running')]} currentPublicId="T-6" />);
    expect(screen.getByText('…')).toHaveAttribute('title', '更早接续：T-3 → T-4');
    expect(screen.queryByTestId('chat-chain-chip-T-3')).toBeNull();
    expect(screen.queryByTestId('chat-chain-chip-T-4')).toBeNull();
    expect(screen.getByTestId('chat-chain-chip-T-5')).toBeInTheDocument();
    expect(screen.getByTestId('chat-chain-chip-T-6')).toHaveClass('current');
  });

  it('T-120 谱系：绑定任务非链尾（有后代）时当前高亮绑定任务、链尾不高亮', () => {
    render(<ChatSessionChain chain={[ref('T-1'), ref('T-2', 'running'), ref('T-3'), ref('T-4')]} currentPublicId="T-2" />);
    expect(screen.getByTestId('chat-chain-chip-T-2')).toHaveClass('current');
    expect(screen.getByTestId('chat-chain-chip-T-4')).not.toHaveClass('current');
    expect(screen.getByTestId('chat-chain-current').parentElement).toBe(screen.getByTestId('chat-chain-chip-T-2'));
  });

  it('T-120 谱系：超代折叠时绑定任务拉回可见区（会话锚点不丢），折叠区悬停展示', () => {
    render(
      <ChatSessionChain chain={[ref('T-1'), ref('T-2', 'running'), ref('T-3'), ref('T-4'), ref('T-5')]} currentPublicId="T-2" />,
    );
    // keep = 最新两代（T-4/T-5）+ 绑定 T-2 → 可见 T-2/T-4/T-5；折叠区 T-1/T-3
    expect(screen.getByTestId('chat-chain-chip-T-2')).toHaveClass('current');
    expect(screen.getByTestId('chat-chain-chip-T-4')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-chain-chip-T-3')).toBeNull();
    expect(screen.getByText('…')).toHaveAttribute('title', '更早接续：T-1 → T-3');
  });
});