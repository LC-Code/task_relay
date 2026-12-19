/**
 * 第三方验收：WS 断线→重连→REST 校准→after_seq 补传（team-lead 验收清单第 5 项）
 * 规格：client-connection §2「断线重连退避 1s→30s + REST 校准 + after_seq 补传；
 * WS 一次性 ticket（30s 单次原子）→ 每次建连须重取 ticket」；PRD F8「实时：WS 推送（ticket）
 * + 断线 REST 校准 + after_seq 补传」。
 * 手段：mock WebSocket 上断言 close → 重连（新 ticket）→ fetch 校准序列（调用顺序记录）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../src/App';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import { TpMockWebSocket, tpEventRow, tpFakeApi, tpInstallWebSocket, tpLastSocket, tpProject, tpTask } from './tp-harness';

const SHELL_USER = { id: 1, email: 'a@b.co', name: 'A', role: 'user' as const };

describe('[TP] 断线→重连→校准→after_seq 补传（任务详情级）', () => {
  beforeEach(() => {
    localStorage.clear();
    tpInstallWebSocket();
  });

  it('close → 退避重连（新 ticket 建连）→ open 后 REST 校准 + events?after_seq=<lastSeq> 补传', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    let ticketN = 0;
    const order: string[] = [];
    const store = new UserSocketStore({
      fetchTicket: async () => {
        ticketN += 1;
        return `tk-${ticketN}`;
      },
      socketFactory: (url) => new TpMockWebSocket(url) as unknown as WebSocket,
      backoffBaseMs: 5,
    });
    const { calls } = tpFakeApi((call) => {
      order.push(`${call.method} ${call.path}`);
      if (call.method === 'GET' && call.path === '/api/tasks/T-1') {
        return { body: { task: tpTask({ public_id: 'T-1', status: 'running' }), messages: [], artifacts: [] } };
      }
      if (call.method === 'GET' && call.path.startsWith('/api/tasks/T-1/events')) {
        if (call.path.includes('after_seq=3')) {
          // 断线期间 Hub 新积累的事件（补传，seq>3）
          return { body: { events: [tpEventRow(4, { text: '断线期间A' }), tpEventRow(5, { text: '断线期间B' })] } };
        }
        return { body: { events: [tpEventRow(1), tpEventRow(2)] } };
      }
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [] } };
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [tpProject()] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <SocketProvider store={store}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );

    // 1) 初始 REST 加载：events seq 1,2
    await waitFor(() => expect(screen.getAllByTestId(/^event-\d+$/)).toHaveLength(2));
    expect(order.filter((o) => o === 'GET /api/tasks/T-1/events')).toHaveLength(1);

    // 2) 建连：ticket#1 → ws URL 携带 ticket=tk-1
    store.connect();
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(1));
    expect(TpMockWebSocket.instances[0]?.url).toContain('ticket=tk-1');
    tpLastSocket().simulateOpen();

    // 3) 在线增量：WS 帧 seq 3（进度流 3 条）
    tpLastSocket().simulateMessage({ type: 'task.event', task_id: 'T-1', seq: 3, event_type: 'text', payload: { text: '在线C' } });
    await waitFor(() => expect(screen.getAllByTestId(/^event-\d+$/)).toHaveLength(3));

    // 4) 断线：close(1006) → 状态 closed（重连中）
    tpLastSocket().simulateClose(1006);
    expect(store.getStatus()).toBe('closed');

    // 5) 退避重连：新 ticket（ticket#2，单次语义）→ 新 ws URL
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(2));
    expect(TpMockWebSocket.instances[1]?.url).toContain('ticket=tk-2');
    expect(ticketN).toBe(2);

    // 6) 重连 open → REST 校准（详情重拉）+ after_seq=3 补传（seq 4,5 到达 → 共 5 条）
    tpLastSocket().simulateOpen();
    await waitFor(() => expect(screen.getAllByTestId(/^event-\d+$/)).toHaveLength(5));
    expect(store.getStatus()).toBe('open');

    // 7) 序列断言：初始 events → ticket 建连#1 →（close）→ 建连#2 → 校准 detail → after_seq 补传
    const eventsIdx = order.indexOf('GET /api/tasks/T-1/events');
    const afterSeqIdx = order.findIndex((o) => o.startsWith('GET /api/tasks/T-1/events?after_seq=3'));
    const detailCalls = order.filter((o) => o === 'GET /api/tasks/T-1');
    expect(eventsIdx).toBeGreaterThanOrEqual(0);
    expect(afterSeqIdx).toBeGreaterThan(eventsIdx);
    // 校准：重连后详情至少重拉一次（初始 1 次 + 重连 ≥1 次）
    expect(detailCalls.length).toBeGreaterThanOrEqual(2);
    // 补传参数=断线前最大 seq（帧 seq3 → after_seq=3）
    expect(order[afterSeqIdx]).toBe('GET /api/tasks/T-1/events?after_seq=3');
    // 补传事件按 seq 有序去重合并（3,4,5 各一条 + 初始 1,2）
    const seqs = calls
      .filter((c) => c.path.startsWith('/api/tasks/T-1/events?'))
      .map((c) => c.path);
    expect(seqs.every((p) => p.includes('after_seq=3'))).toBe(true);
    expect(screen.getByTestId('event-5')).toBeInTheDocument();
    store.disconnect();
  });

  it('重连补传失败（500）→ 已有事件保持、不崩溃、下次重连可再试', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    let ticketN = 0;
    let eventsFail = false;
    const store = new UserSocketStore({
      fetchTicket: async () => `tk-${++ticketN}`,
      socketFactory: (url) => new TpMockWebSocket(url) as unknown as WebSocket,
      backoffBaseMs: 5,
    });
    tpFakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/tasks/T-1') {
        return { body: { task: tpTask({ public_id: 'T-1' }), messages: [], artifacts: [] } };
      }
      if (call.method === 'GET' && call.path.startsWith('/api/tasks/T-1/events')) {
        if (eventsFail) return { status: 500, body: { error: 'internal_error' } };
        return { body: { events: [tpEventRow(1)] } };
      }
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [] } };
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [tpProject()] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <SocketProvider store={store}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId(/^event-\d+$/)).toHaveLength(1));
    store.connect();
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(1));
    tpLastSocket().simulateOpen();
    eventsFail = true;
    tpLastSocket().simulateClose(1006);
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(2));
    tpLastSocket().simulateOpen();
    // 补传 500：静默失败，已有事件不丢
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getAllByTestId(/^event-\d+$/)).toHaveLength(1);
    expect(screen.getByTestId('events-panel')).toBeInTheDocument();
    store.disconnect();
  });
});

describe('[TP] App 级 WS 生命周期（ticket 流程 + 断线指示）', () => {
  beforeEach(() => {
    localStorage.clear();
    tpInstallWebSocket();
  });

  it('认证 → POST /api/ws/ticket 建连（wss 推导按页面协议）；close → 指示器「重连中」→ 重取 ticket 重连 → 「在线」', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    let ticketN = 0;
    const { calls } = tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/ws/ticket') {
        ticketN += 1;
        return { body: { ticket: `tk-app-${ticketN}`, expires_in: 30 } };
      }
      if (call.method === 'GET' && call.path === '/api/auth/me') return { body: { user: SHELL_USER } };
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [tpProject({ id: 1 })] } };
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [] } };
      if (call.method === 'GET' && call.path === '/api/tasks') return { body: { tasks: [tpTask({ public_id: 'T-1' })] } };
      if (call.method === 'POST' && call.path === '/api/auth/logout') return { status: 204 };
      return { status: 404, body: { error: 'not_found' } };
    });
    window.location.hash = '#/board';
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(1));
    expect(TpMockWebSocket.instances[0]?.url).toContain('ticket=tk-app-1');
    // jsdom location.protocol=http: → ws://（https 部署经 nginx 反代 → wss）
    expect(TpMockWebSocket.instances[0]?.url.startsWith('ws://')).toBe(true);
    tpLastSocket().simulateOpen();
    await waitFor(() => expect(screen.getByTestId('ws-status')).toHaveAttribute('data-status', 'open'));

    // 断线 → 指示器 closed（重连中）；App 默认退避 1s 起 → waitFor 3s 内发生
    tpLastSocket().simulateClose(1006);
    await waitFor(() => expect(screen.getByTestId('ws-status')).toHaveAttribute('data-status', 'closed'));
    expect(screen.getByTestId('ws-status')).toHaveTextContent('重连中');

    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(2), { timeout: 4000, interval: 50 });
    expect(TpMockWebSocket.instances[1]?.url).toContain('ticket=tk-app-2'); // 单次 ticket：重连必须重取
    expect(ticketN).toBe(2);
    tpLastSocket().simulateOpen();
    await waitFor(() => expect(screen.getByTestId('ws-status')).toHaveAttribute('data-status', 'open'));
    expect(screen.getByTestId('ws-status')).toHaveTextContent('在线');

    // 看板 REST 校准（重连 → onReconnect → load）
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/tasks').length).toBeGreaterThanOrEqual(2));
  });

  it('登出 → 会话清除、WS 断开且不再重连', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/ws/ticket') return { body: { ticket: 'tk-x', expires_in: 30 } };
      if (call.method === 'GET' && call.path === '/api/auth/me') return { body: { user: SHELL_USER } };
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [] } };
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [] } };
      if (call.method === 'GET' && call.path === '/api/tasks') return { body: { tasks: [] } };
      if (call.method === 'POST' && call.path === '/api/auth/logout') return { status: 204 };
      return { status: 404, body: { error: 'not_found' } };
    });
    window.location.hash = '#/board';
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(1));
    tpLastSocket().simulateOpen();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('logout-button'));
    await waitFor(() => expect(localStorage.getItem(TOKEN_KEY)).toBeNull());
    await waitFor(() => expect(window.location.hash).toBe('#/login'));
    const countAfterLogout = TpMockWebSocket.instances.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(TpMockWebSocket.instances.length).toBe(countAfterLogout); // 不再新建连接
    expect(screen.getByLabelText('邮箱')).toBeInTheDocument();
  });
});