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
import { stubMatchMedia } from '../helpers/mobile';
import { agent, project, task } from '../helpers/fixtures';

function makeTestStore(): UserSocketStore {
  return new UserSocketStore({
    fetchTicket: async () => 'tk',
    socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 5, // 真实计时器下重连立即发生（避免与 waitFor 1s 超时竞态）
  });
}

function renderBoard(routes: FakeHandler, store: UserSocketStore | null = null, selectedProjectId?: number) {
  fakeApi(routes);
  return render(
    <SocketProvider store={store}>
      <AuthProvider client={new ApiClient()}>
        <BoardPage selectedProjectId={selectedProjectId} />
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
    const lanePending = screen.getByTestId('lane-pending_claim');
    expect(within(lanePending).getByTestId('lane-count-pending_claim')).toHaveTextContent('1');
    const laneDone = screen.getByTestId('lane-delivered');
    expect(within(laneDone).getByTestId('lane-count-delivered')).toHaveTextContent('0');
    expect(laneDone).toHaveTextContent('暂无任务');
  });

  it('分组 wrapper 保留 DOM 契约且视觉零样式：无分组头、卡面无项目行、Agent 名在元信息行（T-141）', async () => {
    renderBoard(boardRoutes([task({ public_id: 'T-2', status: 'assigned', project_id: 1, agent_id: 10 })]));
    await waitFor(() => expect(screen.getByTestId('task-T-2')).toBeInTheDocument());
    // T-141 去分类背景板：分组 wrapper 仅作逻辑归属（display:contents），无分组头节点
    expect(screen.getByTestId('board-group-p1').querySelector('.group-label')).toBeNull();
    const card = screen.getByTestId('task-T-2');
    // 卡片瘦身：项目行/项目头像移除，Agent 名收入元信息单行
    expect(within(card).queryByTestId('card-project')).toBeNull();
    expect(within(card).queryByTestId('card-project-avatar')).toBeNull();
    expect(within(card).getByTestId('card-agent')).toHaveTextContent('agent-one');
  });

  it('未归类（悬空项目引用）任务落 orphan 分组 wrapper，卡面无项目行（T-141）', async () => {
    renderBoard(boardRoutes([task({ public_id: 'T-3', status: 'pending', project_id: 99 })]));
    const card = await screen.findByTestId('task-T-3');
    expect(screen.getByTestId('board-group-orphan')).toContainElement(card);
    expect(within(card).queryByTestId('card-project')).toBeNull();
  });

  it('长泳道折叠：超 10 条默认仅展示最近 10 条，展开入口查看全部并可收起（T-141）', async () => {
    const user = userEvent.setup();
    const tasks = Array.from({ length: 12 }, (_, i) =>
      task({ id: 200 + i, public_id: `T-${300 + i}`, status: 'done', project_id: 1 }),
    );
    renderBoard(boardRoutes(tasks));
    await waitFor(() => expect(screen.getByTestId('task-T-311')).toBeInTheDocument());
    const lane = screen.getByTestId('lane-delivered');
    // 默认折叠：id 降序最近 10 条（T-311…T-302），最老两条收起；副行提示折叠口径
    expect(within(lane).queryByTestId('task-T-300')).toBeNull();
    expect(within(lane).queryByTestId('task-T-301')).toBeNull();
    expect(within(lane).getByText('默认显示 10 条')).toBeInTheDocument();
    const more = within(lane).getByTestId('board-more-delivered');
    expect(more).toHaveTextContent('+2 展开');
    await user.click(more);
    // 展开后全量 12 条 + 收起入口
    expect(within(lane).getAllByTestId(/^task-T-/)).toHaveLength(12);
    expect(within(lane).getByTestId('task-T-300')).toBeInTheDocument();
    const less = within(lane).getByTestId('board-less-delivered');
    expect(less).toHaveTextContent('收起');
    await user.click(less);
    expect(within(lane).queryByTestId('task-T-300')).toBeNull();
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

    // 全幅阶段墙：lane testid 为顶层列（项目分组在列内）
    const lane = (_projectId: number, key: string): HTMLElement => screen.getByTestId(`lane-${key}`);

    expect(within(lane(1, 'pending_claim')).getByTestId('task-T-1')).toBeInTheDocument();
    expect(within(lane(1, 'executing')).getByTestId('task-T-2')).toBeInTheDocument();
    expect(within(lane(1, 'executing')).getByTestId('task-T-3')).toBeInTheDocument();
    expect(lane(2, 'waiting_confirm')).toContainElement(screen.getByTestId('task-T-4'));
    expect(lane(2, 'delivered')).toContainElement(screen.getByTestId('task-T-5'));
    expect(lane(2, 'terminated')).toContainElement(screen.getByTestId('task-T-6'));
    expect(lane(1, 'terminated')).toContainElement(screen.getByTestId('task-T-7'));
    expect(lane(1, 'terminated')).toContainElement(screen.getByTestId('task-T-8'));
    // 泳道标题（中文标签）
    expect(screen.getAllByText('待认领').length).toBe(1);
  });

  it('分组 wrapper 不再注入项目色变量（T-141 去分类背景板视觉）', async () => {
    renderBoard(
      boardRoutes([
        task({ public_id: 'T-1', status: 'pending', project_id: 1 }),
        task({ public_id: 'T-2', status: 'pending', project_id: 99 }),
      ]),
    );
    await waitFor(() => expect(screen.getByTestId('task-T-2')).toBeInTheDocument());
    // 分类背景板视觉移除：wrapper 仅逻辑归属，不再携带 --group-color 配色变量
    expect(screen.getByTestId('board-group-p1').style.getPropertyValue('--group-color')).toBe('');
    expect(screen.getByTestId('board-group-orphan').style.getPropertyValue('--group-color')).toBe('');
  });

  it('卡片字段：public_id/title/元信息单行（Agent·时间）/自动提交标记；优先级不上卡面（左缘色条承载）', async () => {
    const tasks = [
      task({
        public_id: 'T-9',
        title: '带标记任务',
        status: 'running',
        agent_id: 10,
        priority: 'urgent',
        followup_of: 5,
        auto_commit_push: 1,
        created_at: '2026-12-18T01:00:00.000Z',
        started_at: '2026-12-18T01:00:00.000Z',
      }),
    ];
    renderBoard(boardRoutes(tasks));
    const card = await screen.findByTestId('task-T-9');
    expect(card).toHaveTextContent('T-9');
    expect(card).toHaveTextContent('带标记任务');
    // T-141 瘦身：项目行移除，Agent 名在元信息单行（悬空 Agent 回退「未指派」语义见下例）
    expect(within(card).getByTestId('card-agent')).toHaveTextContent('agent-one');
    // 优先级徽章不再上卡面（note-p-urgent 纸色仍承载优先级语义）
    expect(card.querySelector('.priority')).toBeNull();
    expect(card.className).toContain('note-p-urgent');
    expect(within(card).getByTestId('autocommit-mark')).toBeInTheDocument();
    // 时间口径：执行中=已进行（created_at → now，卡面 now 为渲染时刻，仅断言口径前缀）
    const timeEl = within(card).getByTestId('card-time');
    expect(timeEl).toHaveTextContent('已进行');
    // T-46 补充：时间居便签左下角，钟表图标 + 时间，悬浮 CSS 气泡（data-tip）提示口径含义
    expect(timeEl.querySelector('.ic-clock')).toBeInTheDocument();
    expect(timeEl).toHaveAttribute('data-tip', '创建至今（执行中）的时长');
  });

  it('卡片字段：待认领卡时间=未认领时长；Agent 未指派回退', async () => {
    renderBoard(boardRoutes([task({ public_id: 'T-1', status: 'pending', project_id: 2, created_at: '2026-12-18T01:00:00.000Z' })]));
    const card = await screen.findByTestId('task-T-1');
    const pendingTime = within(card).getByTestId('card-time');
    expect(pendingTime).toHaveTextContent('未认领');
    expect(pendingTime).toHaveAttribute('data-tip', '创建至今未被认领的时长');
    expect(pendingTime.querySelector('.ic-clock')).toBeInTheDocument();
    expect(within(card).getByTestId('card-agent')).toHaveTextContent('未指派');
  });

  it('接续链：单行链描述上下级谱系（根 → … → 当前 → 下级分支并列）', async () => {
    const tasks = [
      task({ id: 1, public_id: 'T-1', title: '源任务', status: 'done', project_id: 1 }),
      task({ id: 2, public_id: 'T-2', title: '接续一', status: 'running', project_id: 1, followup_of: 1 }),
      task({ id: 3, public_id: 'T-3', title: '分支甲', status: 'pending', project_id: 1, followup_of: 2 }),
      task({ id: 4, public_id: 'T-4', title: '分支乙', status: 'pending', project_id: 1, followup_of: 2 }),
      task({ id: 5, public_id: 'T-5', title: '独立任务', status: 'done', project_id: 1 }),
    ];
    renderBoard(boardRoutes(tasks));
    await screen.findByTestId('task-T-4');

    // T-2：链头 T-1 → 当前 T-2 → 下级分支 T-3、T-4
    expect(within(screen.getByTestId('task-T-2')).getByTestId('followup-chain')).toHaveTextContent('接续链 T-1 → T-2 → T-3、T-4');

    // T-1：链头无上任务 → 链仅当前 + 下级 T-2
    expect(within(screen.getByTestId('task-T-1')).getByTestId('followup-chain')).toHaveTextContent('接续链 T-1 → T-2');

    // T-3：叶子 → 全链回溯 T-1 → T-2 → T-3（当前加粗下划线）
    const chain3 = within(screen.getByTestId('task-T-3')).getByTestId('followup-chain');
    expect(chain3).toHaveTextContent('接续链 T-1 → T-2 → T-3');
    expect(chain3.querySelector('.chainline-current')).toHaveTextContent('T-3');

    // 无谱系任务（无 followup_of 且无下级）不渲染链行
    expect(screen.getByTestId('task-T-5').querySelector('.task-chainline')).toBeNull();
  });

  it('接续链：上任务悬空（已归档脱板等不在列表）→ 链仅含当前编号', async () => {
    const tasks = [task({ id: 2, public_id: 'T-2', title: '接续', status: 'pending', project_id: 1, followup_of: 99 })];
    renderBoard(boardRoutes(tasks));
    const card = await screen.findByTestId('task-T-2');
    expect(within(card).getByTestId('followup-chain')).toHaveTextContent('接续链 T-2');
  });

  it('接续链：WS task.created 推送的接续任务即时入链（新卡回溯 + 源卡链尾追加）', async () => {
    const store = makeTestStore();
    renderBoard(boardRoutes([task({ id: 1, public_id: 'T-1', title: '源任务', status: 'done', project_id: 1 })]), store);
    await screen.findByTestId('task-T-1');
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({
      type: 'task.created',
      task: task({ id: 2, public_id: 'T-2', title: '实时接续', status: 'pending', project_id: 1, followup_of: 1 }),
    });
    await waitFor(() => expect(screen.getAllByTestId('followup-chain')).toHaveLength(2));
    // 新卡回溯上任务编号自已在板列表；源卡 T-1 链尾追加下级 T-2
    expect(within(screen.getByTestId('task-T-2')).getByTestId('followup-chain')).toHaveTextContent('接续链 T-1 → T-2');
    expect(within(screen.getByTestId('task-T-1')).getByTestId('followup-chain')).toHaveTextContent('接续链 T-1 → T-2');
    store.disconnect();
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
      const lane = screen.getByTestId('lane-executing');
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

function renderBoardRaw(routes: FakeHandler) {
  const fa = fakeApi(routes);
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <BoardPage />
      </AuthProvider>
    </SocketProvider>,
  );
  return fa;
}

describe('BoardPage 便签操作（编辑/归档/重新排队）', () => {
  it('终止态卡片显示归档按钮；pending/running 卡片不显示；已归档不显示', async () => {
    renderBoard(
      boardRoutes([
        task({ public_id: 'T-1', status: 'pending', project_id: 1 }),
        task({ public_id: 'T-2', status: 'done', project_id: 1 }),
        task({ public_id: 'T-3', status: 'failed', project_id: 1 }),
        task({ public_id: 'T-4', status: 'running', project_id: 1, agent_id: 10 }),
        task({ public_id: 'T-5', status: 'done', project_id: 1, archived_at: '2026-12-20T00:00:00.000Z' }),
      ]),
    );
    await screen.findByTestId('task-T-1');
    expect(within(screen.getByTestId('task-T-2')).getByTestId('archive-T-2')).toBeInTheDocument();
    expect(within(screen.getByTestId('task-T-3')).getByTestId('archive-T-3')).toBeInTheDocument();
    expect(screen.queryByTestId('archive-T-1')).toBeNull();
    expect(screen.queryByTestId('archive-T-4')).toBeNull();
    expect(screen.queryByTestId('archive-T-5')).toBeNull();
  });

  it('待认领卡片显示编辑按钮；非 pending 卡片不显示', async () => {
    renderBoard(
      boardRoutes([
        task({ public_id: 'T-1', status: 'pending', project_id: 1 }),
        task({ public_id: 'T-2', status: 'done', project_id: 1 }),
        task({ public_id: 'T-4', status: 'running', project_id: 1, agent_id: 10 }),
      ]),
    );
    await screen.findByTestId('task-T-1');
    expect(within(screen.getByTestId('task-T-1')).getByTestId('edit-T-1')).toBeInTheDocument();
    expect(screen.queryByTestId('edit-T-2')).toBeNull();
    expect(screen.queryByTestId('edit-T-4')).toBeNull();
  });

  it('cancelled 未归档卡片显示「重新排队」按钮；其他状态不显示', async () => {
    renderBoard(
      boardRoutes([
        task({ public_id: 'T-1', status: 'cancelled', project_id: 1 }),
        task({ public_id: 'T-2', status: 'failed', project_id: 1 }),
        task({ public_id: 'T-3', status: 'done', project_id: 1 }),
        task({ public_id: 'T-4', status: 'pending', project_id: 1 }),
        task({ public_id: 'T-5', status: 'running', project_id: 1, agent_id: 10 }),
      ]),
    );
    await screen.findByTestId('task-T-1');
    expect(within(screen.getByTestId('task-T-1')).getByTestId('requeue-T-1')).toBeInTheDocument();
    expect(screen.queryByTestId('requeue-T-2')).toBeNull();
    expect(screen.queryByTestId('requeue-T-3')).toBeNull();
    expect(screen.queryByTestId('requeue-T-4')).toBeNull();
    expect(screen.queryByTestId('requeue-T-5')).toBeNull();
  });

  it('点击「重新排队」→ POST requeue → 卡片本地回待认领泳道（pending）', async () => {
    const user = userEvent.setup();
    renderBoardRaw(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-8', status: 'cancelled', project_id: 1 })] } },
        'POST /api/tasks/T-8/requeue': { body: { ok: true } },
      }),
    );
    await user.click(await screen.findByTestId('requeue-T-8'));
    // 本地状态置 pending → 待认领泳道出现（WS task.status 帧双保险，此处 store=null 无帧）
    await waitFor(() => expect(within(screen.getByTestId('lane-pending_claim')).getByTestId('task-T-8')).toBeInTheDocument());
    expect(within(screen.getByTestId('lane-terminated')).queryByTestId('task-T-8')).toBeNull();
  });

  it('重新排队 409 bad_transition（状态竞态）→ 错误横幅「当前状态不可重新排队」且卡片留在终止泳道', async () => {
    const user = userEvent.setup();
    renderBoardRaw(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-9', status: 'cancelled', project_id: 1 })] } },
        'POST /api/tasks/T-9/requeue': { status: 409, body: { error: 'bad_transition' } },
      }),
    );
    await user.click(await screen.findByTestId('requeue-T-9'));
    await waitFor(() => expect(screen.getByTestId('board-action-error')).toHaveTextContent('当前状态不可重新排队'));
    expect(within(screen.getByTestId('lane-terminated')).getByTestId('task-T-9')).toBeInTheDocument();
  });

  it('点击归档 → POST archive → 成功后卡片脱板（归档区语义）', async () => {
    const user = userEvent.setup();
    const { calls } = renderBoardRaw(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-5', status: 'done', project_id: 1 })] } },
        'POST /api/tasks/T-5/archive': {
          body: { task: task({ public_id: 'T-5', status: 'done', project_id: 1, archived_at: '2026-12-21T00:00:00.000Z' }) },
        },
      }),
    );
    await user.click(await screen.findByTestId('archive-T-5'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks/T-5/archive')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('task-T-5')).toBeNull());
  });

  it('归档 409 already_archived → 幂等脱板', async () => {
    const user = userEvent.setup();
    renderBoardRaw(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-6', status: 'done', project_id: 1 })] } },
        'POST /api/tasks/T-6/archive': { status: 409, body: { error: 'already_archived' } },
      }),
    );
    await user.click(await screen.findByTestId('archive-T-6'));
    await waitFor(() => expect(screen.queryByTestId('task-T-6')).toBeNull());
  });

  it('归档 409 not_terminal（状态竞态）→ 错误横幅且卡片保留', async () => {
    const user = userEvent.setup();
    renderBoardRaw(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-7', status: 'done', project_id: 1 })] } },
        'POST /api/tasks/T-7/archive': { status: 409, body: { error: 'not_terminal' } },
      }),
    );
    await user.click(await screen.findByTestId('archive-T-7'));
    await waitFor(() => expect(screen.getByTestId('board-action-error')).toHaveTextContent('仅已完成/失败/已取消'));
    expect(screen.getByTestId('task-T-7')).toBeInTheDocument();
  });

  it('待认领卡片编辑 → 对话框预填 → PATCH 成功后卡片即时更新并关闭', async () => {
    const user = userEvent.setup();
    const routes: FakeHandler = (call) => {
      if (call.method === 'PATCH' && call.path === '/api/tasks/T-1') {
        const body = call.body as { title?: string };
        return {
          body: { task: task({ public_id: 'T-1', status: 'pending', project_id: 1, title: body.title ?? '原标题' }) },
        };
      }
      return routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': {
          body: { tasks: [task({ public_id: 'T-1', status: 'pending', project_id: 1, title: '原标题', priority: 'high', auto_commit_push: 1 })] },
        },
      })(call);
    };
    const { calls } = renderBoardRaw(routes);
    await user.click(await screen.findByTestId('edit-T-1'));
    const dialog = await screen.findByTestId('edit-task-dialog');
    expect(within(dialog).getByTestId('edit-title')).toHaveValue('原标题');
    expect(within(dialog).getByTestId('edit-priority-high')).toHaveAttribute('aria-checked', 'true');
    expect(within(dialog).getByTestId('edit-autocommit')).toBeChecked();
    await user.clear(within(dialog).getByTestId('edit-title'));
    await user.type(within(dialog).getByTestId('edit-title'), '新标题');
    await user.click(within(dialog).getByTestId('edit-priority-urgent'));
    await user.click(within(dialog).getByTestId('task-edit-submit'));
    await waitFor(() => {
      const c = calls.find((x) => x.method === 'PATCH' && x.path === '/api/tasks/T-1');
      expect(c).toBeDefined();
      expect(c?.body).toMatchObject({ title: '新标题', priority: 'urgent' });
    });
    await waitFor(() => expect(screen.getByTestId('task-T-1')).toHaveTextContent('新标题'));
    await waitFor(() => expect(screen.queryByTestId('edit-task-dialog')).toBeNull());
  });

  it('编辑提交 409 not_editable（他端已认领竞态）→ 对话框内提示且保留', async () => {
    const user = userEvent.setup();
    const base = routeTable({
      'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
      'GET /api/agents': { body: { agents: [] } },
      'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-1', status: 'pending', project_id: 1 })] } },
    });
    const routes: FakeHandler = (call) =>
      call.method === 'PATCH' ? { status: 409, body: { error: 'not_editable' } } : base(call);
    renderBoardRaw(routes);
    await user.click(await screen.findByTestId('edit-T-1'));
    const dialog = await screen.findByTestId('edit-task-dialog');
    await user.click(within(dialog).getByTestId('task-edit-submit'));
    await waitFor(() => expect(within(dialog).getByTestId('edit-task-error')).toHaveTextContent('仅待认领'));
    expect(screen.getByTestId('edit-task-dialog')).toBeInTheDocument();
  });
});
describe('BoardPage 项目过滤（侧栏中部选择联动）', () => {
  it('选中项目 → 看板仅显示该项目任务与分组，头部显示过滤提示', async () => {
    renderBoard(
      boardRoutes([
        task({ public_id: 'T-1', status: 'pending', project_id: 1 }),
        task({ public_id: 'T-2', status: 'pending', project_id: 2 }),
      ]),
      null,
      2,
    );
    expect(await screen.findByTestId('task-T-2')).toBeInTheDocument();
    expect(screen.queryByTestId('task-T-1')).toBeNull();
    expect(screen.getByTestId('board-project-filter')).toHaveTextContent('proj-b');
    // 泳道计数随过滤收敛（仅 proj-b 的 1 条待认领）
    expect(within(screen.getByTestId('lane-pending_claim')).getByTestId('lane-count-pending_claim')).toHaveTextContent('1');
  });

  it('未选择项目 → 全项目显示且无过滤提示', async () => {
    renderBoard(
      boardRoutes([
        task({ public_id: 'T-1', status: 'pending', project_id: 1 }),
        task({ public_id: 'T-2', status: 'pending', project_id: 2 }),
      ]),
    );
    expect(await screen.findByTestId('task-T-1')).toBeInTheDocument();
    expect(screen.getByTestId('task-T-2')).toBeInTheDocument();
    expect(screen.queryByTestId('board-project-filter')).toBeNull();
  });

  it('过滤下新建任务对话框项目锁定为选中项目', async () => {
    const user = userEvent.setup();
    renderBoard(boardRoutes([]), null, 2);
    await user.click(await screen.findByTestId('new-task-button'));
    const dialog = await screen.findByTestId('new-task-dialog');
    expect(within(dialog).getByTestId('task-project')).toHaveValue('2');
  });
});

describe('BoardPage 移动端（T-69 列表精简）', () => {
  it('移动端不渲染页头说明（page-desc），任务以精简列表承载', async () => {
    stubMatchMedia(true);
    fakeApi(
      boardRoutes([
        task({ public_id: 'T-1', status: 'pending', project_id: 1, created_at: '2026-12-18T01:00:00.000Z' }),
      ]),
    );
    render(
      <AuthProvider client={new ApiClient()}>
        <BoardPage />
      </AuthProvider>,
    );
    expect(await screen.findByTestId('m-task-T-1')).toBeInTheDocument();
    expect(document.querySelector('.board-page .page-desc')).toBeNull();
  });
});

/** 看板 + 归档端点路由：POST /api/tasks/:id/archive 按 failIds/gate 定制（T-142 批量归档用） */
function archiveRoutes(tasks: ReturnType<typeof task>[], opts: { failIds?: Set<string>; gate?: Promise<void> } = {}): FakeHandler {
  const base = routeTable({
    'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })] } },
    'GET /api/agents': { body: { agents: [] } },
    'GET /api/tasks': { body: { tasks } },
  });
  return async (call) => {
    const m = call.method === 'POST' ? call.path.match(/^\/api\/tasks\/([^/]+)\/archive$/) : null;
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (opts.gate) await opts.gate;
      if (opts.failIds?.has(id)) return { status: 500, body: { error: 'internal_error' } };
      return { body: { task: task({ public_id: id, status: 'done', project_id: 1 }) } };
    }
    return base(call);
  };
}

describe('BoardPage 交付泳道一键归档（T-142）', () => {
  it('按钮条数与泳道未归档任务数一致；仅交付泳道有入口', async () => {
    renderBoard(
      archiveRoutes([
        task({ id: 1, public_id: 'T-1', status: 'done', project_id: 1 }),
        task({ id: 2, public_id: 'T-2', status: 'done', project_id: 1 }),
        task({ id: 3, public_id: 'T-3', status: 'pending', project_id: 1 }),
      ]),
    );
    await screen.findByTestId('task-T-3');
    const btn = screen.getByTestId('lane-archive-all-delivered');
    expect(btn).toHaveTextContent('一键归档全部（2）');
    // 其他泳道不提供一键归档入口
    expect(screen.queryByTestId('lane-archive-all-pending_claim')).toBeNull();
    expect(screen.queryByTestId('lane-archive-all-terminated')).toBeNull();
    expect(screen.queryByTestId('lane-archive-all-executing')).toBeNull();
  });

  it('空泳道（0 条）隐藏按钮', async () => {
    renderBoard(archiveRoutes([task({ public_id: 'T-1', status: 'pending', project_id: 1 })]));
    await screen.findByTestId('task-T-1');
    expect(screen.queryByTestId('lane-archive-all-delivered')).toBeNull();
  });

  it('点击一键归档 → 逐条 POST archive → 整泳道脱板、计数归零、按钮隐藏（7 条跨并发批次）', async () => {
    const user = userEvent.setup();
    const tasks = Array.from({ length: 7 }, (_, i) =>
      task({ id: 400 + i, public_id: `T-${500 + i}`, status: 'done', project_id: 1 }),
    );
    const { calls } = renderBoardRaw(archiveRoutes(tasks));
    await user.click(await screen.findByTestId('lane-archive-all-delivered'));
    await waitFor(() => {
      const archived = calls.filter((c) => c.method === 'POST' && /^\/api\/tasks\/[^/]+\/archive$/.test(c.path));
      expect(archived).toHaveLength(7);
    });
    await waitFor(() => {
      for (let i = 0; i < 7; i += 1) expect(screen.queryByTestId(`task-T-${500 + i}`)).toBeNull();
    });
    const lane = screen.getByTestId('lane-delivered');
    expect(within(lane).getByTestId('lane-count-delivered')).toHaveTextContent('0');
    expect(lane).toHaveTextContent('暂无任务');
    expect(screen.queryByTestId('lane-archive-all-delivered')).toBeNull();
  });

  it('归档中：按钮禁用并显示「归档中…」；完成后整泳道脱板', async () => {
    const user = userEvent.setup();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    renderBoardRaw(
      archiveRoutes(
        [
          task({ id: 1, public_id: 'T-1', status: 'done', project_id: 1 }),
          task({ id: 2, public_id: 'T-2', status: 'done', project_id: 1 }),
        ],
        { gate },
      ),
    );
    const btn = await screen.findByTestId('lane-archive-all-delivered');
    await user.click(btn);
    await waitFor(() => expect(btn).toBeDisabled());
    expect(btn).toHaveTextContent('归档中…');
    release();
    await waitFor(() => expect(screen.queryByTestId('task-T-1')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('task-T-2')).toBeNull());
  });

  it('部分失败 → 错误横幅「已归档 X 条，失败 Y 条」，成功脱板、失败保留且按钮条数收敛', async () => {
    const user = userEvent.setup();
    renderBoardRaw(
      archiveRoutes(
        [
          task({ id: 1, public_id: 'T-1', status: 'done', project_id: 1 }),
          task({ id: 2, public_id: 'T-2', status: 'done', project_id: 1 }),
          task({ id: 3, public_id: 'T-3', status: 'done', project_id: 1 }),
        ],
        { failIds: new Set(['T-2']) },
      ),
    );
    await user.click(await screen.findByTestId('lane-archive-all-delivered'));
    await waitFor(() => expect(screen.getByTestId('board-action-error')).toHaveTextContent('已归档 2 条，失败 1 条'));
    await waitFor(() => {
      expect(screen.queryByTestId('task-T-1')).toBeNull();
      expect(screen.queryByTestId('task-T-3')).toBeNull();
    });
    // 失败任务保留在板；按钮仍在且条数收敛为剩余 1 条
    expect(screen.getByTestId('task-T-2')).toBeInTheDocument();
    expect(screen.getByTestId('lane-archive-all-delivered')).toHaveTextContent('一键归档全部（1）');
  });

  it('项目过滤：条数只计选中项目，点击只归档该项目任务（不影响其他项目）', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(
      archiveRoutes([
        task({ id: 1, public_id: 'T-1', status: 'done', project_id: 1 }),
        task({ id: 2, public_id: 'T-2', status: 'done', project_id: 2 }),
      ]),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <BoardPage selectedProjectId={1} />
        </AuthProvider>
      </SocketProvider>,
    );
    const btn = await screen.findByTestId('lane-archive-all-delivered');
    expect(btn).toHaveTextContent('一键归档全部（1）');
    await user.click(btn);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks/T-1/archive')).toBe(true));
    expect(calls.some((c) => c.path === '/api/tasks/T-2/archive')).toBe(false);
    await waitFor(() => expect(screen.queryByTestId('task-T-1')).toBeNull());
  });
});
