import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../src/App';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { MockWebSocket } from '../helpers/mockSocket';
import { fakeApi, routeTable, type FakeRouteResult } from '../helpers/fakeApi';
import { stubMatchMedia } from '../helpers/mobile';
import { project, task } from '../helpers/fixtures';

/**
 * 移动端 App 壳（≤640px，设计稿 mobile-app-shell-mockup-v1）：
 * 侧边栏退场、底部五槽 Tab、中央＋建任务、任务列表形态、「我的」路由。
 */

function installWs(): void {
  MockWebSocket.reset();
  vi.stubGlobal('WebSocket', MockWebSocket);
}

function routes(): Record<string, FakeRouteResult> {
  return {
    'GET /api/auth/me': { body: { user: { id: 1, email: 'a@b.co', name: 'A', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } } },
    'POST /api/ws/ticket': { body: { ticket: 'tk-m', expires_in: 30 } },
    'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' })] } },
    'GET /api/agents': { body: { agents: [] } },
    'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-9', status: 'running', num_turns: 3 })] } },
    'GET /api/notifications': { body: { notifications: [], unread_count: 0 } },
    'POST /api/auth/logout': { status: 204 },
  };
}

describe('移动端 App 壳', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    installWs();
    stubMatchMedia(true);
    localStorage.setItem(TOKEN_KEY, 'tok');
    fakeApi(routeTable(routes()));
  });

  it('移动端渲染 mobile-shell + 底部 Tab，无侧边栏；看板为列表形态（chips + 卡片）', async () => {
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
    await screen.findByTestId('mobile-board');
    expect(screen.getByTestId('mobile-shell')).toBeInTheDocument();
    expect(screen.getByTestId('bottom-tabs')).toBeInTheDocument();
    expect(screen.queryByTestId('sidenav')).toBeNull();
    expect(screen.queryByTestId('board-wall')).toBeNull();
    expect(screen.getByTestId('m-chip-all')).toBeInTheDocument();
    // T-69 精简卡：耗时（已进行口径）在卡面，回合进度行已下沉详情页
    expect(screen.getByTestId('m-task-T-9')).toHaveTextContent('已进行');
    expect(screen.getByTestId('m-task-T-9')).not.toHaveTextContent('第 3 回合');
  });

  it('中央＋打开全屏建任务对话框（项目已加载）', async () => {
    const user = userEvent.setup();
    render(<App client={new ApiClient()} />);
    await screen.findByTestId('mobile-board');
    await user.click(screen.getByTestId('tab-add'));
    expect(await screen.findByTestId('new-task-dialog')).toBeInTheDocument();
  });

  it('「我的」Tab 路由到 MobileMorePage；任务 Tab 激活态随路由切换', async () => {
    const user = userEvent.setup();
    render(<App client={new ApiClient()} />);
    await screen.findByTestId('mobile-board');
    expect(screen.getByTestId('tab-board')).toHaveAttribute('aria-current', 'page');

    await user.click(screen.getByTestId('tab-more'));
    await screen.findByTestId('more-page');
    expect(screen.getByTestId('tab-more')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('more-agents')).toBeInTheDocument();
  });

  it('二级模块页（Agents）移动端有返回键，点击回真实来源（history.back）', async () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const user = userEvent.setup();
    render(<App client={new ApiClient()} />);
    await screen.findByTestId('mobile-board');
    window.location.hash = '#/agents';
    await screen.findByTestId('mobile-back');
    await user.click(screen.getByTestId('mobile-back'));
    expect(back).toHaveBeenCalledOnce();
    back.mockRestore();
  });
});

describe('移动端 App 壳（桌面视口不启用）', () => {
  it('非移动视口仍渲染 app-shell + 侧边栏（回归保护）', async () => {
    stubMatchMedia(false);
    localStorage.setItem(TOKEN_KEY, 'tok');
    window.location.hash = '';
    fakeApi(routeTable(routes()));
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
    await screen.findByTestId('board');
    expect(screen.getByTestId('sidenav')).toBeInTheDocument();
    expect(screen.queryByTestId('mobile-shell')).toBeNull();
  });
});
