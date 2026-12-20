import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BoardPage } from '../../src/pages/BoardPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';
import { fakeApi, routeTable, type FakeHandler } from '../helpers/fakeApi';
import { agent, project, task } from '../helpers/fixtures';

function makeTestStore(): UserSocketStore {
  return new UserSocketStore({
    fetchTicket: async () => 'tk',
    socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 5, // 真实计时器下重连立即发生（避免与 waitFor 1s 超时竞态）
  });
}

function renderBoard(routes: FakeHandler, store: UserSocketStore | null = null) {
  fakeApi(routes);
  return render(
    <SocketProvider store={store}>
      <AuthProvider client={new ApiClient()}>
        <BoardPage />
      </AuthProvider>
    </SocketProvider>,
  );
}

const boardRoutes = (tasks: ReturnType<typeof task>[]): FakeHandler =>
  routeTable({
    'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })] } },
    'GET /api/agents': { body: { agents: [agent({ id: 10, name: 'agent-one' })] } },
    'GET /api/tasks': { body: { tasks } },
  });

describe('BoardPage 泳道映射', () => {
  beforeEach(() => {
    MockWebSocket.reset();
  });

  it('泳道计数徽章与空态提示', async () => {
    renderBoard(boardRoutes([task({ public_id: 'T-1', status: 'pending', project_id: 1 })]));
    await waitFor(() => expect(screen.getByTestId('task-T-1')).toBeInTheDocument());
    const lanePending = within(screen.getByTestId('project-1')).getByTestId('lane-pending_claim');
    expect(within(lanePending).getByTestId('lane-count-pending_claim')).toHaveTextContent('1');
    const laneDone = within(screen.getByTestId('project-1')).getByTestId('lane-delivered');
    expect(within(laneDone).getByTestId('lane-count-delivered')).toHaveTextContent('0');
    expect(laneDone).toHaveTextContent('暂无任务');
  });

  it('状态 → 泳道：pending=待认领；assigned/running=执行中；waiting_confirm=待确认；done=交付；failed/cancelled/interrupted=终止', async () => {
    const tasks = [
      task({ public_id: 'T-1', status: 'pending', project_id: 1 }),
      task({ public_id: 'T-2', status: 'assigned', project_id: 1, agent_id: 10 }),
      task({ public_id: 'T-3', status: 'running', project_id: 1, agent_id: 10 }),
      task({ public_id: 'T-4', status: 'waiting_confirm', project_id: 2 }),
      task({ public_id: 'T-5', status: 'done', project_id: 2 }),
      task({ public_id: 'T-6', status: 'failed', project_id: 2 }),
      task({ public_id: 'T-7', status: 'cancelled', project_id: 1 }),
      task({ public_id: 'T-8', status: 'interrupted', project_id: 1 }),
    ];
    renderBoard(boardRoutes(tasks));
    await waitFor(() => expect(screen.getByTestId('task-T-1')).toBeInTheDocument());

    const lane = (projectId: number, key: string): HTMLElement =>
      within(screen.getByTestId(`project-${projectId}`)).getByTestId(`lane-${key}`);

    expect(within(lane(1, 'pending_claim')).getByTestId('task-T-1')).toBeInTheDocument();
    expect(within(lane(1, 'executing')).getByTestId('task-T-2')).toBeInTheDocument();
    expect(within(lane(1, 'executing')).getByTestId('task-T-3')).toBeInTheDocument();
    expect(lane(2, 'waiting_confirm')).toContainElement(screen.getByTestId('task-T-4'));
    expect(lane(2, 'delivered')).toContainElement(screen.getByTestId('task-T-5'));
    expect(lane(2, 'terminated')).toContainElement(screen.getByTestId('task-T-6'));
    expect(lane(1, 'terminated')).toContainElement(screen.getByTestId('task-T-7'));
    expect(lane(1, 'terminated')).toContainElement(screen.getByTestId('task-T-8'));
    // 泳道标题（中文标签）
    expect(screen.getAllByText('待认领').length).toBeGreaterThanOrEqual(2);
  });

  it('卡片字段：public_id/title/agent/priority/接续链/自动提交标记', async () => {
    const tasks = [
      task({
        public_id: 'T-9',
        title: '带标记任务',
        status: 'running',
        agent_id: 10,
        priority: 'urgent',
        followup_of: 5,
        auto_commit_push: 1,
        started_at: '2026-12-18T01:00:00.000Z',
      }),
    ];
    renderBoard(boardRoutes(tasks));
    const card = await screen.findByTestId('task-T-9');
    expect(card).toHaveTextContent('T-9');
    expect(card).toHaveTextContent('带标记任务');
    expect(card).toHaveTextContent('agent-one');
    expect(card).toHaveTextContent('紧急');
    expect(within(card).getByTestId('followup-mark')).toBeInTheDocument();
    expect(within(card).getByTestId('autocommit-mark')).toBeInTheDocument();
  });

  it('WS task.created 帧 → 新卡即时入板', async () => {
    const store = makeTestStore();
    renderBoard(boardRoutes([task({ public_id: 'T-1', status: 'pending' })]), store);
    await screen.findByTestId('task-T-1');
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({
      type: 'task.created',
      task: { id: 999, public_id: 'T-9', title: '实时任务', status: 'pending' },
    });
    await waitFor(() => expect(screen.getByTestId('task-T-9')).toBeInTheDocument());
    store.disconnect();
  });

  it('WS task.status 帧 → 卡片换泳道', async () => {
    const store = makeTestStore();
    renderBoard(boardRoutes([task({ public_id: 'T-1', status: 'pending' })]), store);
    await screen.findByTestId('task-T-1');
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.status', task_id: 'T-1', status: 'running' });
    await waitFor(() => {
      const lane = within(screen.getByTestId('project-1')).getByTestId('lane-executing');
      expect(lane).toContainElement(screen.getByTestId('task-T-1'));
    });
    store.disconnect();
  });

  it('WS 重连 → 全量校准（重新拉取 tasks）', async () => {
    const store = makeTestStore();
    const { calls } = fakeApi(boardRoutes([task({ public_id: 'T-1', status: 'pending' })]));
    render(
      <SocketProvider store={store}>
        <AuthProvider client={new ApiClient()}>
          <BoardPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('task-T-1');
    const before = calls.filter((c) => c.path.includes('/api/tasks')).length;
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateClose(1006);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    lastSocket().simulateOpen();
    await waitFor(() => {
      const after = calls.filter((c) => c.path.includes('/api/tasks')).length;
      expect(after).toBeGreaterThan(before);
    });
    store.disconnect();
  });

  it('新建任务对话框 → POST /api/tasks 并跳转详情', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [] } },
        'POST /api/tasks': { status: 201, body: { task: task({ public_id: 'T-77', project_id: 1, title: '新任务' }) } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <BoardPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('new-task-button')).toBeInTheDocument());
    await user.click(screen.getByTestId('new-task-button'));
    const dialog = await screen.findByTestId('new-task-dialog');
    await user.selectOptions(within(dialog).getByLabelText('项目'), '1');
    await user.type(within(dialog).getByLabelText('标题'), '新任务');
    await user.click(within(dialog).getByRole('button', { name: '创建' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    await waitFor(() => expect(window.location.hash).toBe('#/task/T-77'));
  });

  it('加载失败（500）→ 错误横幅', async () => {
    fakeApi(() => ({ status: 500, body: { error: 'internal_error' } }));
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <BoardPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('看板加载失败'));
  });

  it('空项目 → 提示先创建项目', async () => {
    renderBoard(
      routeTable({
        'GET /api/projects': { body: { projects: [] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [] } },
      }),
    );
    await waitFor(() => expect(screen.getByTestId('board')).toHaveTextContent('暂无项目'));
  });

  it('WS agent.status 帧 → 不崩溃且看板保持渲染', async () => {
    const store = makeTestStore();
    renderBoard(boardRoutes([task({ public_id: 'T-1', status: 'pending', agent_id: 10 })]), store);
    await screen.findByTestId('task-T-1');
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'agent.status', agent_id: '10', status: 'offline', last_seen_at: null });
    lastSocket().simulateMessage({ type: 'schedule.fired', schedule_id: 1, task_id: 'T-1' });
    expect(screen.getByTestId('task-T-1')).toBeInTheDocument();
    store.disconnect();
  });
});