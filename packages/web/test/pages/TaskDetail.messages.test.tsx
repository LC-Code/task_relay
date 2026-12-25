import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';
import { fakeApi, routeTable, type FakeHandler, type FakeRouteResult } from '../helpers/fakeApi';
import { artifact, message, questionMessage, task, taskEvent } from '../helpers/fixtures';

function makeTestStore(): UserSocketStore {
  return new UserSocketStore({
    fetchTicket: async () => 'tk',
    socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 5, // 真实计时器下重连立即发生（避免与 waitFor 1s 超时竞态）
  });
}

function detailRoutes(over: {
  task?: Partial<ReturnType<typeof task>>;
  messages?: ReturnType<typeof message>[];
  artifacts?: ReturnType<typeof artifact>[];
  postMessage?: FakeHandler | FakeRouteResult;
}): FakeHandler {
  const base = routeTable({
    'GET /api/tasks/T-1': {
      body: {
        task: task({ public_id: 'T-1', status: 'waiting_confirm', ...over.task }),
        messages: over.messages ?? [],
        artifacts: over.artifacts ?? [],
      },
    },
    'GET /api/tasks/T-1/events': { body: { events: [] } },
  });
  return (call) => {
    if (call.method === 'POST' && call.path === '/api/tasks/T-1/messages') {
      if (typeof over.postMessage === 'function') return over.postMessage(call);
      return (
        over.postMessage ?? {
          status: 201,
          body: { message: message({ id: 600, kind: 'comment', content: 'x', author_type: 'user' }) },
        }
      );
    }
    return base(call);
  };
}

function renderDetail(routes: FakeHandler, store: UserSocketStore | null = null) {
  fakeApi(routes);
  return render(
    <SocketProvider store={store}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
}

describe('TaskDetailPage 对话流（消息 + 实时进度）', () => {
  beforeEach(() => {
    MockWebSocket.reset();
  });

  it('按 author_type 渲染 system/user/agent 气泡', async () => {
    renderDetail(
      detailRoutes({
        task: { status: 'running' },
        messages: [
          message({ id: 1, author_type: 'system', kind: 'status', content: '任务已创建' }),
          message({ id: 2, author_type: 'user', kind: 'comment', content: '用户消息' }),
          message({ id: 3, author_type: 'agent', kind: 'result', content: 'Agent 结果' }),
        ],
      }),
    );
    const thread = await screen.findByTestId('message-thread');
    expect(within(thread).getByTestId('msg-1')).toHaveTextContent('任务已创建');
    expect(within(thread).getByTestId('msg-1')).toHaveAttribute('data-author', 'system');
    expect(within(thread).getByTestId('msg-2')).toHaveAttribute('data-author', 'user');
    expect(within(thread).getByTestId('msg-3')).toHaveAttribute('data-author', 'agent');
  });

  it('question 消息渲染选项按钮；点选 → POST messages {content: option}', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(
      detailRoutes({ messages: [questionMessage()], postMessage: { body: { answered: true } } }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    const q = await screen.findByTestId('msg-501');
    expect(q).toHaveTextContent('选择哪个方案？');
    const optA = within(q).getByTestId('qopt-0');
    expect(optA).toHaveTextContent('方案A');
    await user.click(optA);
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.path === '/api/tasks/T-1/messages');
      expect(post?.body).toEqual({ content: '方案A' });
    });
  });

  it('已答复的 question（meta.answered）→ 选项不再可点，显示已答复标记', async () => {
    renderDetail(
      detailRoutes({
        messages: [questionMessage({ meta_json: JSON.stringify({ answered: true, answer: '方案A' }) })],
      }),
    );
    const q = await screen.findByTestId('msg-501');
    expect(q).toHaveTextContent('已答复');
    expect(q).toHaveTextContent('方案A');
    expect(within(q).queryByTestId('qopt-0')).toBeNull();
  });

  it('hub 格式已答复 meta（answered_option）→ 标记回显所选选项', async () => {
    renderDetail(
      detailRoutes({
        messages: [questionMessage({ meta_json: JSON.stringify({ answered: true, answered_option: '测试环境' }) })],
      }),
    );
    const q = await screen.findByTestId('msg-501');
    expect(q).toHaveTextContent('已答复：测试环境');
    expect(within(q).queryByTestId('qopt-0')).toBeNull();
  });

  it('终止态（done）→ 写入框移除并提示；question 选项禁用', async () => {
    renderDetail(
      detailRoutes({
        task: { status: 'done' },
        messages: [questionMessage()],
      }),
    );
    await screen.findByTestId('message-thread');
    expect(screen.queryByTestId('message-input')).toBeNull();
    expect(screen.getByTestId('terminal-hint')).toHaveTextContent('终止');
    expect(within(screen.getByTestId('msg-501')).getByTestId('qopt-0')).toBeDisabled();
  });

  it('写消息遇 409 terminal_state → 显示错误提示', async () => {
    const user = userEvent.setup();
    renderDetail(
      detailRoutes({
        task: { status: 'running' },
        postMessage: { status: 409, body: { error: 'terminal_state' } },
      }),
    );
    const input = await screen.findByTestId('message-input');
    await user.type(input, '迟到消息');
    await user.click(screen.getByTestId('message-send'));
    await waitFor(() => expect(screen.getByTestId('detail-error')).toHaveTextContent('任务已终止'));
  });

  it('正常发送消息 → POST {content} 成功后线程追加', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(
      detailRoutes({
        task: { status: 'running' },
        postMessage: { status: 201, body: { message: message({ id: 601, author_type: 'user', kind: 'comment', content: '加油' }) } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('message-input');
    await user.type(screen.getByTestId('message-input'), '加油');
    await user.click(screen.getByTestId('message-send'));
    await waitFor(() => expect(screen.getByTestId('msg-601')).toHaveTextContent('加油'));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ content: '加油' });
  });

  it('WS task.message 帧 → 线程实时追加', async () => {
    const store = makeTestStore();
    renderDetail(detailRoutes({ task: { status: 'running' } }), store);
    await screen.findByTestId('message-thread');
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({
      type: 'task.message',
      task_id: 'T-1',
      message: { id: 700, kind: 'comment', content: 'WS 消息', author_type: 'agent' },
    });
    await waitFor(() => expect(screen.getByTestId('msg-700')).toHaveTextContent('WS 消息'));
    store.disconnect();
  });

  it('WS task.status 帧 → 状态徽章更新为 running', async () => {
    const store = makeTestStore();
    renderDetail(detailRoutes({ task: { status: 'waiting_confirm' } }), store);
    await screen.findByTestId('task-status');
    expect(screen.getByTestId('task-status')).toHaveTextContent('待确认');
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.status', task_id: 'T-1', status: 'running' });
    await waitFor(() => expect(screen.getByTestId('task-status')).toHaveTextContent('执行中'));
    store.disconnect();
  });

  it('其它任务的事件帧被忽略', async () => {
    const store = makeTestStore();
    renderDetail(detailRoutes({ task: { status: 'running' } }), store);
    await screen.findByTestId('message-thread');
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.status', task_id: 'T-OTHER', status: 'done' });
    expect(screen.getByTestId('task-status')).toHaveTextContent('执行中');
    store.disconnect();
  });
});

describe('TaskDetailPage 进度流/时间线/diff', () => {
  it('REST 初始事件加载（payload JSON 解析）+ WS task.event 追加 + 重连 after_seq 补传', async () => {
    const store = makeTestStore();
    const handler = vi.fn((call: { method: string; path: string }) => {
      if (call.method === 'GET' && call.path === '/api/tasks/T-1') {
        return { body: { task: task({ public_id: 'T-1', status: 'running' }), messages: [], artifacts: [] } };
      }
      if (call.method === 'GET' && call.path.startsWith('/api/tasks/T-1/events')) {
        if (call.path.includes('after_seq=3')) {
          return { body: { events: [taskEvent({ id: 902, seq: 4, type: 'text', payload: JSON.stringify({ text: '补传事件' }) })] } };
        }
        return { body: { events: [taskEvent({ id: 901, seq: 2, type: 'text', payload: JSON.stringify({ text: '初始事件' }) })] } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    fakeApi(handler);
    render(
      <SocketProvider store={store}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    const panel = await screen.findByTestId('message-thread');
    await waitFor(() => expect(within(panel).getByTestId('event-2')).toHaveTextContent('初始事件'));

    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.event', task_id: 'T-1', seq: 2, event_type: 'text', payload: { text: '重复' } });
    // seq<=maxSeq 去重：不出现第二条 event-2
    expect(within(panel).getAllByTestId('event-2')).toHaveLength(1);

    lastSocket().simulateMessage({ type: 'task.event', task_id: 'T-1', seq: 3, event_type: 'tool_use', payload: { name: 'Bash', input: { cmd: 'ls' } } });
    // T-79 降噪：工具事件不再渲染对话气泡（改动文件聚合在右栏 Changes 卡），但 seq 游标照常推进
    await waitFor(() => expect(within(panel).queryByTestId('event-3')).toBeNull());

    // 断线重连 → 以 maxSeq=3 补传（after_seq=3 拉回 seq4）
    lastSocket().simulateClose(1006);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    lastSocket().simulateOpen();
    await waitFor(() => expect(handler.mock.calls.some((c) => String(c[0].path).includes('after_seq=3'))).toBe(true));
    await waitFor(() => expect(within(panel).getByTestId('event-4')).toHaveTextContent('补传事件'));
    store.disconnect();
  });

  it('kind=status 消息进入状态时间线', async () => {
    renderDetail(
      detailRoutes({
        messages: [
          message({ id: 1, author_type: 'system', kind: 'status', content: '状态：pending → assigned' }),
          message({ id: 2, author_type: 'system', kind: 'status', content: '状态：assigned → running' }),
        ],
      }),
    );
    const timeline = await screen.findByTestId('status-timeline');
    expect(within(timeline).getAllByTestId(/status-item/)).toHaveLength(2);
    expect(timeline).toHaveTextContent('pending → assigned');
  });

  it('终态变更查看区（T-93）：右侧边栏最终变更卡 = diff_snapshot 文件列表 + 提交简表', async () => {
    renderDetail(
      detailRoutes({
        task: {
          status: 'done',
          diff_snapshot: 'diff --git a/x b/x\n+line',
          commits_json: JSON.stringify([{ sha: 'abc1234', message: 'fix bug' }]),
        },
      }),
    );
    const aside = await screen.findByTestId('detail-aside');
    const finalCard = await within(aside).findByTestId('changes-panel');
    expect(finalCard.getAttribute('data-final')).toBe('1');
    const file = within(finalCard).getByTestId('final-file-0');
    expect(file).toHaveTextContent('x');
    expect(within(file).getByText('+1')).toBeInTheDocument();
    const commits = within(finalCard).getByTestId('changes-commits');
    expect(within(commits).getByTestId('final-commit-abc1234')).toHaveTextContent('fix bug');
  });
});