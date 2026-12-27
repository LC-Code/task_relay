import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MobileMorePage } from '../../src/pages/MobileMorePage';
import { ApiClient } from '../../src/api/client';
import { fakeApi, routeTable } from '../helpers/fakeApi';
import type { AuthUser } from '../../src/api/types';

const USER: AuthUser = { id: 1, email: 'a@b.co', name: 'A', role: 'user' };
const ADMIN: AuthUser = { id: 2, email: 'root@b.co', name: 'R', role: 'admin' };

function renderPage(user: AuthUser): void {
  fakeApi(routeTable({ 'GET /api/auth/me': { body: { user } } }));
  render(<MobileMorePage user={user} wsStatus="open" onLogout={vi.fn()} client={new ApiClient()} />);
}

describe('MobileMorePage（移动端「我的」）', () => {
  it('用户卡展示用户名/邮箱；低频入口 Agents/项目/调度/归档/工作报告，普通用户无管理', () => {
    renderPage(USER);
    expect(screen.getByTestId('more-user-card')).toHaveTextContent('a@b.co');
    expect(screen.getByTestId('more-agents')).toHaveAttribute('href', '#/agents');
    expect(screen.getByTestId('more-projects')).toHaveAttribute('href', '#/projects');
    expect(screen.getByTestId('more-schedules')).toHaveAttribute('href', '#/schedules');
    expect(screen.getByTestId('more-archive')).toHaveAttribute('href', '#/archive');
    expect(screen.getByTestId('more-reports')).toHaveAttribute('href', '#/reports');
    expect(screen.getByTestId('more-stats')).toHaveAttribute('href', '#/stats');
    expect(screen.queryByTestId('more-admin')).toBeNull();
  });

  it('admin 用户显示管理入口', () => {
    renderPage(ADMIN);
    expect(screen.getByTestId('more-admin')).toHaveAttribute('href', '#/admin');
  });

  it('登出触发回调', async () => {
    const onLogout = vi.fn();
    fakeApi(routeTable({}));
    render(<MobileMorePage user={USER} wsStatus="open" onLogout={onLogout} client={new ApiClient()} />);
    await userEvent.setup().click(screen.getByTestId('more-logout'));
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it('点击用户卡打开用户面板（模态对话框）', async () => {
    renderPage(USER);
    await userEvent.setup().click(screen.getByTestId('more-user-card'));
    await waitFor(() => expect(screen.getByRole('dialog', { name: '用户面板' })).toBeInTheDocument());
  });
});
