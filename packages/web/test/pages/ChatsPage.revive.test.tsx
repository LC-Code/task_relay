import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { SocketProvider } from '../../src/ws/context';
import type { UserSocketStore } from '../../src/ws/socket';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi } from '../helpers/fakeApi';
import { fakeOpenStore } from '../helpers/fakeWsStore';
import { project } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/**
 * 会话中心 × converted 直接发消息即复活（T-94）：
 * converted 会话输入解禁——首条消息走 POST /revive（原子复活 converted→active + 落首条 +
 * 派发 Agent），成功后详情栏操作行与列表徽章平滑转 active 形态；续聊走普通消息端点
 * （复活端点不再被调）。closed 会话保持只读不复活（回归守卫）。
 * 10s 列表轮询在测试窗口内静默运行（fakeApi 幂等返回）。
 */

function item(over: Partial<ChatSessionListItem> & { id: number }): ChatSessionListItem {
  return {
    project_id: 1,
    status: 'active',
    summary: null,
    preview: null,
    message_count: 0,
    created_at: '2026-12-23 08:00:00',
    updated_at: '2026-12-23 09:00:00',
    ...over,
  };
}

function sess(over: Partial<ChatSession> & { id: number }): ChatSession {
  return {
    project_id: 1,
    status: 'active',
    session_id: null,
    summary: null,
    created_at: '2026-12-23 08:00:00',
    updated_at: '2026-12-23 09:00:00',
    ...over,
  };
}

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return { role: 'user', kind: 'message', content: 'c', status: 'replied', error: null, created_at: '2026-12-23 08:30:00', ...over };
}

interface State {
  items: ChatSessionListItem[];
  detail: ChatSession;
  messages: ChatMessage[];
  /** POST /revive 调用次数 + 请求体 */
  reviveCount: number;
  reviveBody: Record<string, unknown> | null;
  /** POST /:id/messages 请求体 content 序列（续聊走普通通道） */
  postContents: string[];
  /** 消息 id 发号器（复活首条与续聊消息共用） */
  nextMsgId: number;
}

function harness(state: State): { calls: ReturnType<typeof fakeApi>['calls']; store: ReturnType<typeof fakeOpenStore> } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') return { body: { sessions: state.items } };
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      // 复活后首条 pending 收敛为 replied（模拟 Agent 回复经轮询到达——pending 气泡阻塞续发守卫）
      const messages =
        state.reviveCount > 0
          ? state.messages.map((m) => (m.status === 'pending' ? { ...m, status: 'replied' as const } : m))
          : state.messages;
      return { body: { session: state.detail, messages, last_id: messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    // 复活端点（T-80）：Hub 原子 converted→active + 落首条 + 派发
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/revive$/.test(call.path)) {
      state.reviveCount += 1;
      state.reviveBody = call.body as Record<string, unknown>;
      const content = String((call.body as { content?: string }).content ?? '');
      state.detail = { ...state.detail, status: 'active' };
      state.items = state.items.map((it) => (it.id === state.detail.id ? { ...it, status: 'active' as const } : it));
      const m = msg({ id: state.nextMsgId, role: 'user', content, status: 'pending' });
      state.nextMsgId += 1;
      state.messages = [...state.messages, m];
      return { status: 201, body: { session: state.detail, message: m } };
    }
    // 普通消息端点（复活后续聊通道）
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/messages$/.test(call.path)) {
      const content = String((call.body as { content?: string }).content ?? '');
      state.postContents.push(content);
      const m = msg({ id: state.nextMsgId, role: 'user', content, status: 'pending' });
      state.nextMsgId += 1;
      state.messages = [...state.messages, m];
      return { status: 201, body: { message: m } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  // T-133：假 WS store 恒 open（面板零轮询，生产实时通道形态）——复活首条本地追加后
  // pending 收敛靠 chat.event 帧（测试手动 emit，模拟 Agent 回复落库后推帧）
  const store = fakeOpenStore();
  render(
    <AuthProvider client={new ApiClient()}>
      <SocketProvider store={store as unknown as UserSocketStore}>
        <ChatsPage />
      </SocketProvider>
    </AuthProvider>,
  );
  return { calls, store };
}

describe('ChatsPage × converted 直接发消息即复活（T-94）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('converted 会话：输入解禁 + 复活指引；首条消息走 /revive 原子复活 → 徽章/操作行平滑转 active；续聊走普通端点', async () => {
    window.location.hash = '';
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 4, status: 'converted', preview: '已转化的讨论' })],
      detail: sess({ id: 4, status: 'converted', task: { public_id: 'T-9', status: 'done' } }),
      messages: [msg({ id: 30, role: 'agent', content: '实现完成' })],
      reviveCount: 0,
      reviveBody: null,
      postContents: [],
      nextMsgId: 100,
    };
    const { store } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-4')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-4'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    // 输入解禁（复活草稿态可发）+ 详情栏复活指引
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
    expect(screen.getByTestId('chats-revive-hint')).toBeInTheDocument();
    // 首条消息 → 复活端点（原子复活+落首条）
    await user.type(screen.getByTestId('chat-input'), '复活后续聊');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(state.reviveCount).toBe(1));
    expect(state.reviveBody).toMatchObject({ content: '复活后续聊' });
    // Agent 回复落库后推帧（hub 真实序）：复活首条 pending → replied，解除续发阻塞守卫
    const first = state.messages[state.messages.length - 1];
    store.emit({ type: 'chat.event', session_id: 4, message: { ...first, status: 'replied' } });
    // 平滑转 active：列表徽章「进行中」+ 操作行转 active 形态（转为任务可用）
    await waitFor(() => expect(screen.getByTestId('chats-status-4')).toHaveTextContent('进行中'));
    await waitFor(() => expect(screen.getByTestId('chats-to-task')).toBeInTheDocument());
    // 续聊 → 普通消息端点（复活端点不再被调，T-94 回归点）
    await user.type(screen.getByTestId('chat-input'), '对就是这样');
    await waitFor(() => expect(screen.getByTestId('chat-send')).toBeEnabled()); // 首条 sending/pending 收尾
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(state.postContents).toEqual(['对就是这样']));
    expect(state.reviveCount).toBe(1);
  });

  it('closed 会话：保持只读不复活（输入禁用 + 占位标注只读 + 无复活指引）', async () => {
    window.location.hash = '';
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 3, status: 'closed', preview: '已结束的讨论' })],
      detail: sess({ id: 3, status: 'closed' }),
      messages: [msg({ id: 20, role: 'agent', content: '方案已确认' })],
      reviveCount: 0,
      reviveBody: null,
      postContents: [],
      nextMsgId: 100,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-3')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-3'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(screen.getByTestId('chat-input')).toBeDisabled();
    expect(screen.getByTestId('chat-input')).toHaveAttribute('placeholder', '会话已结束（只读）');
    expect(screen.queryByTestId('chats-revive-hint')).toBeNull();
  });
});