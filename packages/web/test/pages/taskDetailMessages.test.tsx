import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import { installMockWebSocket, lastSocket, MockWebSocket } from '../helpers/mockSocket';
import { fakeApi, type FakeCall, type FakeRouteResult } from '../helpers/fakeApi';
import { message, task } from '../helpers/fixtures';
import type { Message, TaskDetail, UserPushFrame } from '../../src/api/types';

/**
 * 任务详情消息发送去重回归（T-63 §5）：
 * 生产时序 = hub 落库后立即 WS 推 task.message 帧 + REST 响应随后返回（HTTP 往返更慢）。
 * 修复前：WS 帧分支按 id 去重、REST 分支裸 append → 同一条用户消息渲染两条，刷新才恢复一条。
 */

const PUB = 'T-1';

function detail(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    task: task({ public_id: PUB, status: 'running' }),
    messages: [message({ id: 500, author_type: 'agent', content: '在跑' })],
    artifacts: [],
    chain: [],
    ...over,
  };
}

interface Harness {
  calls: FakeCall[];
  socket: () => MockWebSocket;
}

type Handler = (call: FakeCall) => FakeRouteResult | Promise<FakeRouteResult>;

/** 渲染详情页 + WS store（MockWebSocket）；socketRef 供 POST handler 内推帧（时序模拟） */
function renderPage(handler: Handler): Harness {
  const { calls } = fakeApi(handler);
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  const socketRef: { current: MockWebSocket | null } = { current: null };
  const store = new UserSocketStore({
    fetchTicket: async () => 'tk-test',
    socketFactory: (url) => {
      const ws = new MockWebSocket(url);
      socketRef.current = ws;
      // 微任务后置 open：模拟建连成功（store 赋值 onopen 前就绪也无妨——readyState 已 OPEN）
      setTimeout(() => ws.simulateOpen(), 0);
      return ws as unknown as WebSocket;
    },
    backoffBaseMs: 5,
  });
  store.connect();
  render(
    <SocketProvider store={store}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId={PUB} />
      </AuthProvider>
    </SocketProvider>,
  );
  return { calls, socket: () => socketRef.current ?? lastSocket() };
}

/** 基础路由：me/task/events/agents/projects（POST messages 由各用例注入） */
function baseRoutes(d: TaskDetail, postMessages?: (call: FakeCall) => unknown): Handler {
  return (call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path === '/api/ws/ticket') return { body: { ticket: 'tk-test' } };
    if (call.method === 'GET' && call.path === `/api/tasks/${PUB}`) return { body: d };
    if (call.method === 'GET' && call.path === `/api/tasks/${PUB}/events`) return { body: { events: [] } };
    if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [] } };
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [] } };
    if (call.method === 'POST' && call.path === `/api/tasks/${PUB}/messages`) return postMessages?.(call) ?? { status: 404 };
    return { status: 404, body: { error: 'not_found' } };
  };
}

/** 等 WS 建连 + 详情加载完成（输入框出现且 socket open） */
async function ready(h: Harness): Promise<void> {
  await screen.findByTestId('message-input');
  await waitFor(() => expect(h.socket().readyState).toBe(1));
}

describe('任务详情消息发送去重（T-63 回归）', () => {
  beforeEach(() => {
    localStorage.clear();
    installMockWebSocket();
  });

  it('WS task.message 帧先到、REST 响应后到 → 同一条消息只渲染一次（修复前渲染两次）', async () => {
    const user = userEvent.setup();
    const h = renderPage(
      baseRoutes(detail(), () => {
        const m = message({ id: 601, author_type: 'user', content: '先到帧' });
        const frame: UserPushFrame = { type: 'task.message', task_id: PUB, message: m as Message };
        // 模拟 hub：落库后立即推 WS 帧（先于 REST 响应到达——生产每次发送必现的时序）
        setTimeout(() => h.socket().simulateMessage(frame), 0);
        // REST 响应经 HTTP 往返，晚于 WS 帧
        return new Promise((resolve) => {
          setTimeout(() => resolve({ status: 201, body: { message: m } }), 30);
        });
      }),
    );
    await ready(h);

    await user.type(screen.getByTestId('message-input'), '先到帧');
    await user.click(screen.getByTestId('message-send'));

    await waitFor(() => {
      expect(h.calls.filter((c) => c.method === 'POST' && c.path === `/api/tasks/${PUB}/messages`).length).toBe(1);
    });
    // 关键断言：REST 返回 + WS 帧都到达后，消息 601 只渲染一个节点
    await waitFor(() => expect(document.querySelectorAll('[data-testid="msg-601"]').length).toBe(1));
    await new Promise((r) => setTimeout(r, 80));
    expect(document.querySelectorAll('[data-testid="msg-601"]').length).toBe(1);
    expect(screen.getAllByText('先到帧').length).toBe(1);
  });

  it('REST 先返回、WS 帧后到（反向时序）→ 仍只渲染一次', async () => {
    const user = userEvent.setup();
    const h = renderPage(
      baseRoutes(detail(), () => {
        const m = message({ id: 700, author_type: 'user', content: '反向时序' });
        const frame: UserPushFrame = { type: 'task.message', task_id: PUB, message: m as Message };
        return new Promise((resolve) => {
          // REST 立即返回；WS 帧延迟到达
          resolve({ status: 201, body: { message: m } });
          setTimeout(() => h.socket().simulateMessage(frame), 30);
        });
      }),
    );
    await ready(h);

    await user.type(screen.getByTestId('message-input'), '反向时序');
    await user.click(screen.getByTestId('message-send'));

    await waitFor(() => expect(document.querySelectorAll('[data-testid="msg-700"]').length).toBe(1));
    await new Promise((r) => setTimeout(r, 80));
    expect(document.querySelectorAll('[data-testid="msg-700"]').length).toBe(1);
    expect(screen.getAllByText('反向时序').length).toBe(1);
  });
});
