import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BottomTabs } from '../../src/components/mobile/BottomTabs';

describe('BottomTabs（移动端底部五槽导航）', () => {
  it('渲染五槽：任务/会话/＋/通知/我的，链接指向对应 hash 路由', () => {
    render(<BottomTabs active="board" onAdd={vi.fn()} />);
    expect(screen.getByTestId('tab-board')).toHaveAttribute('href', '#/board');
    expect(screen.getByTestId('tab-chats')).toHaveAttribute('href', '#/chats');
    expect(screen.getByTestId('tab-notifications')).toHaveAttribute('href', '#/notifications');
    expect(screen.getByTestId('tab-more')).toHaveAttribute('href', '#/more');
    expect(screen.getByTestId('tab-add')).toBeInTheDocument();
  });

  it('激活槽 aria-current=page，其余无', () => {
    render(<BottomTabs active="chats" onAdd={vi.fn()} />);
    expect(screen.getByTestId('tab-chats')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('tab-board')).not.toHaveAttribute('aria-current');
  });

  it('中央＋点击触发 onAdd（任意页面直达建任务）', async () => {
    const onAdd = vi.fn();
    const user = userEvent.setup();
    render(<BottomTabs active="more" onAdd={onAdd} />);
    await user.click(screen.getByTestId('tab-add'));
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it('通知未读角标：缺省/0 隐藏；正数显示；>99 封顶 99+', () => {
    const { rerender } = render(<BottomTabs active="board" onAdd={vi.fn()} />);
    expect(screen.queryByTestId('tab-unread-badge')).toBeNull();

    rerender(<BottomTabs active="board" onAdd={vi.fn()} unreadCount={0} />);
    expect(screen.queryByTestId('tab-unread-badge')).toBeNull();

    rerender(<BottomTabs active="board" onAdd={vi.fn()} unreadCount={3} />);
    expect(screen.getByTestId('tab-unread-badge')).toHaveTextContent('3');

    rerender(<BottomTabs active="board" onAdd={vi.fn()} unreadCount={120} />);
    expect(screen.getByTestId('tab-unread-badge')).toHaveTextContent('99+');
  });
});
