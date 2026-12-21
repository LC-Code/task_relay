import { describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SideNav } from '../../src/components/SideNav';
import type { AuthUser } from '../../src/api/types';

const USER: AuthUser = { id: 1, email: 'a@b.co', name: 'A', role: 'user' };
const ADMIN: AuthUser = { id: 2, email: 'root@b.co', name: 'R', role: 'admin' };

type SideNavProps = Parameters<typeof SideNav>[0];

function renderNav(props: Partial<SideNavProps> = {}): void {
  render(<SideNav user={USER} wsStatus="open" active="board" onLogout={vi.fn()} {...props} />);
}

describe('SideNav 侧边导航', () => {
  it('渲染导航菜单、用户登录信息与登出；普通用户无管理入口', () => {
    renderNav();
    const nav = screen.getByTestId('sidenav');
    expect(within(nav).getByTestId('nav-board')).toBeInTheDocument();
    expect(within(nav).getByTestId('nav-archive')).toBeInTheDocument();
    expect(within(nav).getByTestId('nav-agents')).toBeInTheDocument();
    expect(within(nav).getByTestId('nav-projects')).toBeInTheDocument();
    expect(within(nav).getByTestId('nav-schedules')).toBeInTheDocument();
    expect(within(nav).queryByTestId('nav-admin')).toBeNull();
    expect(within(nav).getByText('a@b.co')).toBeInTheDocument();
    expect(within(nav).getByTestId('logout-button')).toBeInTheDocument();
  });

  it('admin 用户显示管理入口', () => {
    renderNav({ user: ADMIN });
    expect(screen.getByTestId('nav-admin')).toBeInTheDocument();
  });

  it('当前路由菜单项高亮（aria-current）', () => {
    renderNav({ active: 'agents' });
    expect(screen.getByTestId('nav-agents')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('nav-board')).not.toHaveAttribute('aria-current');
  });

  it('点击登出触发回调', async () => {
    const onLogout = vi.fn();
    const user = userEvent.setup();
    render(<SideNav user={USER} wsStatus="open" active="board" onLogout={onLogout} />);
    await user.click(screen.getByTestId('logout-button'));
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it('通知入口常驻（nav-notifications → #/notifications）', () => {
    renderNav();
    const item = within(screen.getByTestId('sidenav')).getByTestId('nav-notifications');
    expect(item).toHaveAttribute('href', '#/notifications');
    expect(item).toHaveTextContent('通知');
  });

  it('未读角标：缺省/0 隐藏；正数显示；>99 封顶 99+', () => {
    renderNav();
    expect(screen.queryByTestId('notifications-badge')).toBeNull();

    cleanup();
    renderNav({ unreadCount: 3 });
    expect(screen.getByTestId('notifications-badge')).toHaveTextContent('3');

    cleanup();
    renderNav({ unreadCount: 120 });
    expect(screen.getByTestId('notifications-badge')).toHaveTextContent('99+');
  });

  it('notifications 路由高亮（aria-current）', () => {
    renderNav({ active: 'notifications' });
    expect(screen.getByTestId('nav-notifications')).toHaveAttribute('aria-current', 'page');
  });
});