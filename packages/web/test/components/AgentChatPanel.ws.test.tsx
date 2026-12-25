import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { AgentChatPanel } from '../../src/components/AgentChatPanel';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';
import { fakeApi } from '../helpers/fakeApi';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * Agent 沟通面板 × chat.event 实时帧（P1 第 8 帧）：
 * 帧到达 → 按消息 id 去重合并（亚秒级，轮询间隔拉大到不干扰）；重复帧/同 id 推进去重；
 * 他会话帧忽略；断线（store 关闭不重连）→ REST 轮询兜底仍达；summary 帧 → 即时校准回填回调。
 */

const session = (over: Partial<ChatSession> = {}): ChatSession => ({
  id: 1,
  project_id: 1,
  status: 'active',
  session_id: null,
  summary: null,
  created_at: '2026-12-22 08:00:00',
  updated_at: '2026-12-22 08:00:00',
  ...over,
});

const msg = (over: Partial<ChatMessage> & { id: number }): ChatMessage => ({
  role: 'user',
  kind: 'message',
  content: 'c',
  status: 'replied',
  error: null,
  created_at: '2026-12-22 08:00:00',
  ...over,
});

interface State {
  messages: ChatMessage[];
  sess?: ChatSession;
}

function setup(state: State, props: Partial<ComponentProps<typeof AgentChatPanel>> = {}, opts: { backoffBaseMs?: number } = {}) {
  fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
      return { status: 200, body: { session: state.sess ?? session(), messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  const store = new UserSocketStore({
    fetchTicket: async () => 'tk-1',
    socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: opts.backoffBaseMs ?? 5000,
    backoffMaxMs: 30_000,
  });
  const view = render(
    <SocketProvider store={store}>
      <AgentChatPanel session={state.sess ?? session()} onClose={() => undefined} {...props} />
    </SocketProvider>,
  );
  store.connect();
  return { store, ...view };
}

async function openSocket(): Promise<MockWebSocket> {
  await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
  const sock = lastSocket();
  sock.simulateOpen();
  return sock;
}

const chatEvent = (sessionId: number, message: ChatMessage): Record<string, unknown> => ({
  type: 'chat.event',
  session_id: sessionId,
  message,
});

beforeEach(() => {
  MockWebSocket.reset();
});

describe('AgentChatPanel × chat.event 实时帧', () => {
  it('帧到达即渲染 Agent 回复（轮询间隔 600s 不触发 → 只可能来自 WS 帧链路）', async () => {
    const state: State = { messages: [] };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    // 模拟 Hub 时序：先落库（REST 可查）再推帧
    const reply = msg({ id: 2, role: 'agent', content: '实时回复' });
    state.messages = [msg({ id: 1, role: 'user', content: '问题' }), reply];
    sock.simulateMessage(chatEvent(1, reply));
    await waitFor(() => expect(screen.getByTestId('chat-msg-agent')).toHaveTextContent('实时回复'));
  });

  it('同 id 重复帧去重；同 id 内容推进替换不追加', async () => {
    const state: State = { messages: [] };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    const reply = msg({ id: 2, role: 'agent', content: '第一版' });
    state.messages = [reply];
    sock.simulateMessage(chatEvent(1, reply));
    sock.simulateMessage(chatEvent(1, reply));
    await waitFor(() => expect(screen.getAllByTestId('chat-msg-agent')).toHaveLength(1));
    const v2 = msg({ id: 2, role: 'agent', content: '第二版' });
    state.messages = [v2];
    sock.simulateMessage(chatEvent(1, v2));
    await waitFor(() => expect(screen.getByTestId('chat-msg-agent')).toHaveTextContent('第二版'));
    expect(screen.getAllByTestId('chat-msg-agent')).toHaveLength(1);
  });

  it('他会话 chat.event 忽略（session_id 不匹配不入面板）', async () => {
    const state: State = { messages: [] };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    state.messages = [msg({ id: 2, role: 'agent', content: '别人的消息' })];
    sock.simulateMessage(chatEvent(999, msg({ id: 2, role: 'agent', content: '别人的消息' })));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('chat-msg-agent')).toBeNull();
  });

  it('断线（不重连窗口内）REST 轮询兜底仍达消息——降级路径不变', async () => {
    const state: State = { messages: [] };
    setup(state, { pollIntervalMs: 10 }, { backoffBaseMs: 60_000 });
    const sock = await openSocket();
    sock.simulateClose();
    // WS 已断（重连退避 60s 内不会恢复）→ 仅靠轮询
    state.messages = [msg({ id: 1, role: 'user', content: 'q' }), msg({ id: 2, role: 'agent', content: '轮询兜底回复' })];
    await waitFor(() => expect(screen.getByTestId('chat-msg-agent')).toHaveTextContent('轮询兜底回复'), { timeout: 3000 });
  });

  it('summary 帧 → 即时 REST 校准 → onSummarySettled 回填回调（帧不携 session.summary）', async () => {
    const onSummarySettled = vi.fn();
    const reqRow = msg({ id: 1, role: 'system', kind: 'summarize_request', content: '', status: 'pending' });
    const summaryRow = msg({ id: 2, role: 'system', kind: 'summary', content: '{"title":"T","description":"D"}' });
    const state: State = { messages: [reqRow], sess: session({ summary: { title: 'T', description: 'D' } }) };
    setup(state, { pollIntervalMs: 600_000, summarizeFromId: 1, onSummarySettled });
    const sock = await openSocket();
    // Hub 已落 summary 行 + summary_json（REST 可查）→ 推帧
    state.messages = [msg({ ...reqRow, status: 'replied' }), summaryRow];
    sock.simulateMessage(chatEvent(1, summaryRow));
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledWith({ ok: true, summary: { title: 'T', description: 'D' } }), {
      timeout: 3000,
    });
  });

  it('Agent 回复以 Markdown 渲染（代码块/列表成块级节点）；用户消息保持纯文本', async () => {
    const state: State = { messages: [] };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    const reply = msg({ id: 2, role: 'agent', content: '## 方案\n- 项一\n\n```ts\nconst a = 1;\n```' });
    state.messages = [msg({ id: 1, role: 'user', content: 'q' }), reply];
    sock.simulateMessage(chatEvent(1, reply));
    await waitFor(() => expect(screen.getByTestId('chat-msg-agent')).toBeInTheDocument());
    const bubble = screen.getByTestId('chat-msg-agent');
    expect(bubble.querySelector('h2')?.textContent).toBe('方案');
    expect(bubble.querySelector('pre code')?.textContent).toContain('const a = 1;');
    expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('q');
  });

  it('chat.event 携 kind=task_progress → 实时合并渲染进度卡片（T-γ：新进度即滚屏可见）', async () => {
    const state: State = {
      messages: [msg({ id: 1, role: 'user', content: 'q' })],
      sess: session({ task: { public_id: 'T-9', status: 'running' } }),
    };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    // 模拟 Hub：里程碑进度行落库后推帧（面板按 id 去重合并 + 渲染进度卡片）
    const progress = msg({ id: 2, kind: 'task_progress', role: 'system', content: '测试通过：全绿', milestone: null });
    state.messages = [msg({ id: 1, role: 'user', content: 'q' }), progress];
    sock.simulateMessage(chatEvent(1, progress));
    await waitFor(() => expect(screen.getByTestId('chat-progress-2')).toHaveTextContent('测试通过：全绿'));
    expect(screen.getByTestId('chat-progress-2')).toHaveTextContent('进度'); // 无里程碑 → 通用徽章
    // 伴随任务链接（session.task 绑定引用）
    expect(screen.getByTitle('查看伴随任务 T-9')).toHaveAttribute('href', '#/task/T-9');
  });

  it('chat.event 携 milestone 枚举 → 里程碑徽章标签（started）', async () => {
    const state: State = { messages: [] };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    const started = msg({ id: 3, kind: 'task_progress', role: 'system', content: '任务已开始执行', milestone: 'started' });
    state.messages = [started];
    sock.simulateMessage(chatEvent(1, started));
    await waitFor(() => expect(screen.getByTestId('chat-progress-3')).toHaveTextContent('开始执行'));
  });
});
/* ---------- 执行中指令注入状态（T-δ）：chat.event 实时收敛徽章 ---------- */

describe('AgentChatPanel × chat.event 注入状态（T-δ）', () => {
  it('task_inject_ack 后的 chat.event（queued → injected）→ 徽章实时收敛「已注入」', async () => {
    const state: State = {
      messages: [msg({ id: 4, role: 'user', content: '补充：加 CSV 导出', inject_state: 'queued' })],
    };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    // 模拟 Hub 时序：agent ack injected → hub 推 chat.event（同 id 推进替换）
    const injected = msg({ id: 4, role: 'user', content: '补充：加 CSV 导出', inject_state: 'injected' });
    state.messages = [injected];
    sock.simulateMessage(chatEvent(1, injected));
    await waitFor(() => expect(screen.getByTestId('chat-inject-status-4')).toHaveTextContent('已注入'));
    expect(screen.queryByTestId('chat-inject-card-4')).toBeNull();
  });
});
