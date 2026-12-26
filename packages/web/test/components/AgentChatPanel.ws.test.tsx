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
  const { calls } = fakeApi((call) => {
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
  return { store, calls, ...view };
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
    // REST 侧保持空（T-121 起 openSocket 的状态翻转即触发一轮校准 tick）——
    // 断言窗口内唯一可能的消息来源是帧；他会话帧被忽略 → 面板无 agent 气泡
    state.messages = [];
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
    // T-127：帧携行归属编号 task_public_id（hub 落库列透出）→ 链接按行渲染
    const progress = msg({
      id: 2,
      kind: 'task_progress',
      role: 'system',
      content: '测试通过：全绿',
      milestone: null,
      task_public_id: 'T-9',
    });
    state.messages = [msg({ id: 1, role: 'user', content: 'q' }), progress];
    sock.simulateMessage(chatEvent(1, progress));
    await waitFor(() => expect(screen.getByTestId('chat-progress-2')).toHaveTextContent('测试通过：全绿'));
    expect(screen.getByTestId('chat-progress-2')).toHaveTextContent('进度'); // 无里程碑 → 通用徽章
    // 归属任务链接（行归属编号，与 REST 同值）
    expect(screen.getByTitle('查看归属任务 T-9')).toHaveAttribute('href', '#/task/T-9');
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

/* ---------- 回合内工具活动条（T-102）：chat_tool_activity 经 chat.event 合成行下发 ---------- */

describe('AgentChatPanel × 回合内工具活动（T-102）', () => {
  const activity = (turnMessageId: number, tool: string, summary: string): Record<string, unknown> =>
    chatEvent(1, {
      id: -turnMessageId,
      role: 'system',
      kind: 'tool_activity',
      content: summary,
      status: 'replied',
      error: null,
      attachments: [],
      milestone: null,
      inject_state: null,
      verdict: null,
      tool,
      created_at: '2026-12-26 08:00:00',
    } as ChatMessage);

  it('pending 回合收到 tool_activity 帧 → 「思考中」气泡下渲染活动条（不入消息流）', async () => {
    const state: State = { messages: [msg({ id: 5, role: 'user', content: '帮我看看', status: 'pending' })] };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    await waitFor(() => expect(screen.getByTestId('chat-pending')).toBeInTheDocument());
    sock.simulateMessage(activity(5, 'Read', 'src/a.ts'));
    sock.simulateMessage(activity(5, 'Grep', 'grep TODO'));
    const bar = await waitFor(() => screen.getByTestId('chat-tool-activity'));
    expect(bar).toHaveTextContent('思考中 · 工具活动');
    expect(screen.getByTestId('chat-tool-row-0')).toHaveTextContent('Read');
    expect(screen.getByTestId('chat-tool-row-0')).toHaveTextContent('src/a.ts');
    expect(screen.getByTestId('chat-tool-row-1')).toHaveTextContent('Grep');
    // 不入消息流：无新增气泡（仅原 pending 用户消息）
    expect(screen.queryByTestId('chat-msg-agent')).toBeNull();
  });

  it('回合结束（pending→replied 帧推进）→ 活动条消失（回合内临时态、不落库）', async () => {
    const state: State = { messages: [msg({ id: 5, role: 'user', content: '帮我看看', status: 'pending' })] };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    sock.simulateMessage(activity(5, 'Read', 'src/a.ts'));
    await waitFor(() => expect(screen.getByTestId('chat-tool-activity')).toBeInTheDocument());
    // Hub 时序：chat_reply 落库 → 推同 id 用户行（status=replied）→ 前端回合结束清活动条
    const settled = msg({ id: 5, role: 'user', content: '帮我看看', status: 'replied' });
    state.messages = [settled, msg({ id: 6, role: 'agent', content: '答' })];
    sock.simulateMessage(chatEvent(1, settled));
    await waitFor(() => expect(screen.queryByTestId('chat-tool-activity')).toBeNull());
    expect(screen.getByTestId('chat-msg-agent')).toHaveTextContent('答');
  });

  it('新回合（不同 message_id）活动行重置；他回合帧不串线', async () => {
    const state: State = { messages: [msg({ id: 5, role: 'user', content: '第一问', status: 'pending' })] };
    setup(state, { pollIntervalMs: 600_000 });
    const sock = await openSocket();
    sock.simulateMessage(activity(5, 'Read', '第一回合读文件'));
    await waitFor(() => expect(screen.getByTestId('chat-tool-row-0')).toHaveTextContent('第一回合读文件'));
    // 回合 5 结束 → 新回合 9 pending（用户再发一问）
    state.messages = [msg({ id: 5, role: 'user', content: '第一问', status: 'replied' }), msg({ id: 9, role: 'user', content: '第二问', status: 'pending' })];
    sock.simulateMessage(chatEvent(1, msg({ id: 5, role: 'user', content: '第一问', status: 'replied' })));
    sock.simulateMessage(chatEvent(1, msg({ id: 9, role: 'user', content: '第二问', status: 'pending' })));
    sock.simulateMessage(activity(9, 'Glob', '第二回合列文件'));
    await waitFor(() => expect(screen.getByTestId('chat-tool-row-0')).toHaveTextContent('第二回合列文件'));
    expect(screen.getAllByTestId(/^chat-tool-row-/)).toHaveLength(1); // 旧回合行已随清除重置
  });
});

/* ---------- 轮询治理（T-121）：2s 全量轮询降级为断线兜底 ---------- */

describe('AgentChatPanel × 轮询治理（T-121）', () => {
  const countPoll = (calls: { method: string; path: string }[]): number => calls.filter((c) => c.method === 'GET' && c.path === '/api/chat/sessions/1').length;

  /** 有界等稳：等待出现一个完整 100ms 零增长窗口（停轮生效的确定性判据）。
   *  固定观察窗计数「≤1」在满套件负载下是竞态断言（停轮翻转延迟溢出窗即假失败）——
   *  改为等稳后断言稳态持续，语义等价且负载鲁棒；30 窗（3s）未稳返回 Infinity（=停轮失效，断言必挂）。 */
  const waitPollStable = async (calls: { method: string; path: string }[]): Promise<number> => {
    let prev = countPoll(calls);
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      const cur = countPoll(calls);
      if (cur === prev) return cur;
      prev = cur;
    }
    return Number.POSITIVE_INFINITY;
  };

  it('WS open → 定时轮询停止（open 窗口内零周期请求）；断线 → 兜底轮询恢复；重连 → 校准后停', async () => {
    const state: State = { messages: [] };
    const { store, calls } = setup(state, { pollIntervalMs: 20 }, { backoffBaseMs: 60_000 });
    const sock = await openSocket();
    // open 前（connecting/idle）兜底轮询在跑；open 后 effect 翻转停轮（可能带一次首轮校准 tick）——
    // 等稳（容忍翻转延迟）后断言稳态持续零增长；若停轮失效（20ms 周期）则等稳永不收敛必挂
    const stoppedAt = await waitPollStable(calls);
    expect(stoppedAt).toBeLessThan(Number.POSITIVE_INFINITY);
    await new Promise((r) => setTimeout(r, 200));
    expect(countPoll(calls)).toBe(stoppedAt);

    // 断线 → 兜底轮询恢复（20ms 周期持续增长；重连退避 60s 不会自动抢跑）
    sock.simulateClose();
    const t1 = countPoll(calls);
    await waitFor(() => expect(countPoll(calls)).toBeGreaterThan(t1 + 3), { timeout: 2000 });

    // 退避窗口内手动重连成功 → 校准一轮 + 停轮（同一等稳模式，容忍校准 tick 落点抖动）
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    lastSocket().simulateOpen();
    const stoppedAt2 = await waitPollStable(calls);
    expect(stoppedAt2).toBeLessThan(Number.POSITIVE_INFINITY);
    await new Promise((r) => setTimeout(r, 200));
    expect(countPoll(calls)).toBe(stoppedAt2);
  });

  it('store 为 null（未包 Provider）→ 保持全时兜底轮询（降级环境行为不回退）', async () => {
    const state: State = { messages: [] };
    const { calls } = fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
        return { status: 200, body: { session: session(), messages: state.messages, last_id: null } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<AgentChatPanel session={session()} onClose={() => undefined} pollIntervalMs={20} />);
    await waitFor(() => expect(countPoll(calls)).toBeGreaterThan(2), { timeout: 2000 });
  });
});
