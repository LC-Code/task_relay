import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('通知入口不在菜单（T-122 迁出）；铃铛入口在用户区（notifications-bell → #/notifications）', () => {
    renderNav();
    const aside = screen.getByTestId('sidenav');
    const menu = aside.querySelector('.sidenav-menu') as HTMLElement;
    expect(within(menu).queryByTestId('nav-notifications')).toBeNull();
    const foot = aside.querySelector('.sidenav-foot') as HTMLElement;
    const bell = within(foot).getByTestId('notifications-bell');
    expect(bell).toHaveAttribute('href', '#/notifications');
    expect(within(bell).queryByTestId('notifications-badge')).toBeNull();
  });

  it('未读角标挂铃铛右上角：缺省/0 隐藏；正数显示；>99 封顶 99+', () => {
    renderNav();
    expect(screen.queryByTestId('notifications-badge')).toBeNull();

    cleanup();
    renderNav({ unreadCount: 3 });
    const badge = within(screen.getByTestId('notifications-bell')).getByTestId('notifications-badge');
    expect(badge).toHaveTextContent('3');
    expect(badge).toHaveAttribute('aria-label', '3 条未读通知');

    cleanup();
    renderNav({ unreadCount: 120 });
    expect(within(screen.getByTestId('notifications-bell')).getByTestId('notifications-badge')).toHaveTextContent('99+');
  });

  it('notifications 路由高亮（铃铛 aria-current）', () => {
    renderNav({ active: 'notifications' });
    expect(screen.getByTestId('notifications-bell')).toHaveAttribute('aria-current', 'page');
  });

  it('统计入口常驻（nav-stats → #/stats，T-110）；stats 路由高亮', () => {
    renderNav();
    const item = within(screen.getByTestId('sidenav')).getByTestId('nav-stats');
    expect(item).toHaveAttribute('href', '#/stats');
    expect(item).toHaveTextContent('统计');

    cleanup();
    renderNav({ active: 'stats' });
    expect(screen.getByTestId('nav-stats')).toHaveAttribute('aria-current', 'page');
  });

  it('工作报告入口常驻（nav-reports → #/reports，T-138）；reports 路由高亮', () => {
    renderNav();
    const item = within(screen.getByTestId('sidenav')).getByTestId('nav-reports');
    expect(item).toHaveAttribute('href', '#/reports');
    expect(item).toHaveTextContent('工作报告');

    cleanup();
    renderNav({ active: 'reports' });
    expect(screen.getByTestId('nav-reports')).toHaveAttribute('aria-current', 'page');
  });

  it('会话入口角标（T-115）：缺省/0 隐藏；正数显示；>99 封顶 99+；与通知角标互不干扰', () => {
    renderNav();
    expect(screen.queryByTestId('chats-badge')).toBeNull();

    cleanup();
    renderNav({ chatsUnreadCount: 5 });
    expect(screen.getByTestId('chats-badge')).toHaveTextContent('5');
    expect(screen.queryByTestId('notifications-badge')).toBeNull();

    cleanup();
    renderNav({ chatsUnreadCount: 120, unreadCount: 2 });
    expect(screen.getByTestId('chats-badge')).toHaveTextContent('99+');
    expect(screen.getByTestId('notifications-badge')).toHaveTextContent('2');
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

  it('铃铛与用户行互不干扰：点铃铛不开用户面板（T-122）', async () => {
    const user = userEvent.setup();
    renderNav({ unreadCount: 2 });
    await user.click(screen.getByTestId('notifications-bell'));
    expect(screen.queryByRole('dialog', { name: '用户面板' })).toBeNull();
    await user.click(screen.getByTestId('user-panel-button'));
    expect(await screen.findByRole('dialog', { name: '用户面板' })).toBeInTheDocument();
  });
});

describe('SideNav 项目父子树（T-95 方案 B）', () => {
  const PROJECTS = [project({ id: 1, name: 'taskRelay', color: '#22c55e' }), project({ id: 2, name: 'Raisethink_TaskRelay', color: '#8b5cf6' })];

  it('组父节点（全部项目）无头像；叶子行带头像（字母=首字符、底色=color）', () => {
    renderNav({ projects: PROJECTS, selectedProjectId: null });
    const section = within(screen.getByTestId('sidenav')).getByTestId('sidenav-projects');
    const allLabel = within(section).getByTestId('project-filter-all');
    expect(allLabel.closest('.tree-group-row')?.querySelector('.entity-avatar')).toBeNull();
    // 头像数量 = 叶子项目数（组父节点不占头像）
    expect(section.querySelectorAll('.entity-avatar')).toHaveLength(PROJECTS.length);
    const avatar = within(section).getByTestId('project-avatar-1');
    expect(avatar).toHaveTextContent('T');
    expect(avatar).toHaveStyle({ background: 'rgb(34, 197, 94)' });
  });

  it('点组父箭头折叠子列表：叶子消失、组名回全部入口保留；再点恢复', async () => {
    const user = userEvent.setup();
    renderNav({ projects: PROJECTS, selectedProjectId: null });
    const section = within(screen.getByTestId('sidenav')).getByTestId('sidenav-projects');
    const caret = within(section).getByTestId('tree-caret-all');
    expect(caret).toHaveAttribute('aria-expanded', 'true');

    await user.click(caret);
    expect(caret).toHaveAttribute('aria-expanded', 'false');
    expect(within(section).queryByTestId('project-filter-1')).toBeNull();
    expect(within(section).getByTestId('project-filter-all')).toBeInTheDocument();

    await user.click(caret);
    expect(within(section).getByTestId('project-filter-1')).toBeVisible();
  });

  it('点组父箭头不触发筛选回调（箭头=折叠、文字=选全部，交互分离）', async () => {
    const user = userEvent.setup();
    const onSelectProject = vi.fn();
    renderNav({ projects: PROJECTS, selectedProjectId: null, onSelectProject });
    await user.click(within(screen.getByTestId('sidenav-projects')).getByTestId('tree-caret-all'));
    expect(onSelectProject).not.toHaveBeenCalled();
    await user.click(within(screen.getByTestId('sidenav-projects')).getByTestId('project-filter-all'));
    expect(onSelectProject).toHaveBeenCalledWith(null);
  });
});

describe('SideNav 项目区折叠组（记住上次状态）', () => {
  const PROJECTS = [project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'fusion' })];
  const STORAGE_KEY = 'taskrelay.sidenav.projectsCollapsed';

  beforeEach(() => {
    window.localStorage.clear();
  });

  it('默认展开；点击组头折叠（aria-expanded=false、项目行不可见）；再点恢复', async () => {
    const user = userEvent.setup();
    renderNav({ projects: PROJECTS, selectedProjectId: 1 });
    const section = screen.getByTestId('sidenav-projects');
    const toggle = within(section).getByTestId('sidenav-projects-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(section).getByTestId('project-filter-1')).toBeVisible();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(section).queryByTestId('project-filter-1')).toBeNull();
    expect(within(section).queryByTestId('project-filter-all')).toBeNull();

    await user.click(toggle);
    expect(within(section).getByTestId('project-filter-1')).toBeVisible();
  });

  it('折叠状态持久化：折叠写入 localStorage 并在重新挂载后保持；展开写回', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <SideNav user={USER} wsStatus="open" active="board" onLogout={vi.fn()} projects={PROJECTS} selectedProjectId={1} />,
    );
    await user.click(screen.getByTestId('sidenav-projects-toggle'));
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('1');
    unmount();

    renderNav({ projects: PROJECTS, selectedProjectId: 1 });
    expect(screen.getByTestId('sidenav-projects-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('project-filter-1')).toBeNull();

    await userEvent.setup().click(screen.getByTestId('sidenav-projects-toggle'));
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('0');
  });

  it('折叠时组头保留上下文：选中项目 → 显示项目名；全部 → 显示「全部」', async () => {
    const user = userEvent.setup();
    renderNav({ projects: PROJECTS, selectedProjectId: 2 });
    const toggle = screen.getByTestId('sidenav-projects-toggle');
    await user.click(toggle);
    expect(toggle).toHaveTextContent('fusion');

    cleanup();
    renderNav({ projects: PROJECTS, selectedProjectId: null });
    expect(screen.getByTestId('sidenav-projects-toggle')).toHaveTextContent('全部');
  });
});