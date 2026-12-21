import { describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SideNav } from '../../src/components/SideNav';
import type { AuthUser } from '../../src/api/types';
import { project } from '../helpers/fixtures';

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

describe('SideNav 三段布局：中部项目过滤区 + 底部用户面板入口', () => {
  it('中部渲染「全部项目」与各项目；点击触发选择回调，选中项 aria-pressed', async () => {
    const user = userEvent.setup();
    const onSelectProject = vi.fn();
    renderNav({
      projects: [project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })],
      selectedProjectId: 2,
      onSelectProject,
    });
    const section = within(screen.getByTestId('sidenav')).getByTestId('sidenav-projects');
    expect(within(section).getByTestId('project-filter-1')).toHaveTextContent('proj-a');
    expect(within(section).getByTestId('project-filter-2')).toHaveTextContent('proj-b');
    expect(within(section).getByTestId('project-filter-2')).toHaveAttribute('aria-pressed', 'true');
    expect(within(section).getByTestId('project-filter-all')).toHaveAttribute('aria-pressed', 'false');
    await user.click(within(section).getByTestId('project-filter-1'));
    expect(onSelectProject).toHaveBeenCalledWith(1);
    await user.click(within(section).getByTestId('project-filter-all'));
    expect(onSelectProject).toHaveBeenCalledWith(null);
  });

  it('项目列表未加载（null）→ 中部显示加载提示', () => {
    renderNav({ projects: null });
    expect(within(screen.getByTestId('sidenav')).getByTestId('sidenav-projects')).toHaveTextContent('加载项目…');
  });

  it('底部用户区点击 → 打开用户面板（模态对话框）', async () => {
    const user = userEvent.setup();
    renderNav();
    await user.click(screen.getByTestId('user-panel-button'));
    expect(await screen.findByRole('dialog', { name: '用户面板' })).toBeInTheDocument();
  });
});