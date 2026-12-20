import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App';
import { ApiClient, TOKEN_KEY } from '../src/api/client';
import { MockWebSocket, lastSocket } from './helpers/mockSocket';
import { fakeApi, routeTable, type FakeRouteResult } from './helpers/fakeApi';
import { project, task } from './helpers/fixtures';

function installWs(): void {
  MockWebSocket.reset();
  vi.stubGlobal('WebSocket', MockWebSocket);
}

type ShellUser = { id: number; email: string; name: string; role: 'admin' | 'user' };

function shellRouteRecord(user: ShellUser): Record<string, FakeRouteResult> {
  return {
    'GET /api/auth/me': { body: { user } },
    'POST /api/ws/ticket': { body: { ticket: 'tk-app', expires_in: 30 } },
    'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
    'GET /api/agents': { body: { agents: [] } },
    'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-1', status: 'pending' })] } },
    'POST /api/auth/logout': { status: 204 },
  };
}

describe('App 路由守卫与全局壳', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    installWs();
  });

  it('无 token → 重定向 #/login 并渲染登录页', async () => {
    fakeApi(routeTable({}));
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/login'));
    expect(screen.getByLabelText('邮箱')).toBeInTheDocument();
  });

  it('公开路由不包裹 app-shell（登出后登录页不被侧栏 grid 挤压）', async () => {
    fakeApi(routeTable({}));
    window.location.hash = '#/login';
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(screen.getByLabelText('邮箱')).toBeInTheDocument());
    expect(document.querySelector('.auth-layout')).toBeInTheDocument();
    expect(document.querySelector('.app-shell')).toBeNull();
  });

  it('已认证（role=user）→ #/board；导航无「管理」入口；WS 指示器随连接更新', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    fakeApi(routeTable(shellRouteRecord({ id: 1, email: 'a@b.co', name: 'A', role: 'user' })));
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
    expect(await screen.findByTestId('task-T-1')).toBeInTheDocument();

    const nav = screen.getByTestId('sidenav');
    expect(within(nav).getByTestId('nav-board')).toBeInTheDocument();
    expect(within(nav).queryByTestId('nav-admin')).toBeNull();

    // WS：App 建连（ticket → socket）→ open → 指示器「在线」
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    expect(lastSocket().url).toContain('ticket=tk-app');
    lastSocket().simulateOpen();
    await waitFor(() => expect(screen.getByTestId('ws-status')).toHaveAttribute('data-status', 'open'));
    expect(screen.getByTestId('ws-status')).toHaveTextContent('在线');
  });

  it('StrictMode 双调用下会话校准仍完成，不停留在加载态', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    fakeApi(routeTable(shellRouteRecord({ id: 1, email: 'a@b.co', name: 'A', role: 'user' })));
    render(
      <StrictMode>
        <App client={new ApiClient()} />
      </StrictMode>,
    );
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
    expect(await screen.findByTestId('task-T-1')).toBeInTheDocument();
  });

  it('role=admin → 导航含「管理」入口，可进入审批页', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        ...shellRouteRecord({ id: 1, email: 'root@b.co', name: 'R', role: 'admin' }),
        'GET /api/users': { body: { users: [] } },
        'GET /api/audit-logs': { body: { logs: [] } },
      }),
    );
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
    await user.click(screen.getByTestId('nav-admin'));
    await waitFor(() => expect(window.location.hash).toBe('#/admin'));
    expect(await screen.findByTestId('admin-page')).toBeInTheDocument();
  });

  it('会话中收到 unauthorized 事件 → 清 token 并跳登录', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    fakeApi(routeTable(shellRouteRecord({ id: 1, email: 'a@b.co', name: 'A', role: 'user' })));
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
    window.dispatchEvent(new CustomEvent('taskrelay:unauthorized'));
    await waitFor(() => expect(window.location.hash).toBe('#/login'));
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it('登出 → 清会话回登录页', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    const user = userEvent.setup();
    fakeApi(routeTable(shellRouteRecord({ id: 1, email: 'a@b.co', name: 'A', role: 'user' })));
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
    await user.click(screen.getByTestId('logout-button'));
    await waitFor(() => expect(window.location.hash).toBe('#/login'));
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it('未知路由 → 页面不存在', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    window.location.hash = '#/nope';
    fakeApi(routeTable(shellRouteRecord({ id: 1, email: 'a@b.co', name: 'A', role: 'user' })));
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(screen.getByText('页面不存在')).toBeInTheDocument());
  });

  it('非 admin 直接访问 #/admin → 无权提示', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    window.location.hash = '#/admin';
    fakeApi(routeTable(shellRouteRecord({ id: 1, email: 'a@b.co', name: 'A', role: 'user' })));
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('无权访问'));
  });
});