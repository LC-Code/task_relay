import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/**
 * 会话中心页（T-63）：列表渲染 / active 续聊 / 显式结束 / closed 只读转任务。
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
  deleted: number[];
  /** 新建会话（POST /api/chat/sessions）记录的 project_id */
  createdProjects: number[];
  /** 首句消息（POST /:id/messages）记录的 {sessionId, content} */
  sentFirst: Array<{ sessionId: number; content: string }>;
  /** 首句发送被拒状态码（0/缺省 = 放行；测试中切换模拟 Agent 离线→恢复） */
  firstMsgReject?: number;
  /** 建会话被拒状态码 + 错误码（缺省放行） */
  createReject?: { status: number; error: string };
  nextSessionId?: number;
}

function harness(state: State): { calls: FakeCall[] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') return { body: { sessions: state.items } };
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: state.detail, messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    if (call.method === 'DELETE' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      state.deleted.push(Number(call.path.split('/').pop()));
      state.detail = { ...state.detail, status: 'closed' };
      state.items = state.items.map((it) => (it.id === state.detail.id ? { ...it, status: 'closed' as const } : it));
      return { status: 204 };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      if (state.createReject) return { status: state.createReject.status, body: { error: state.createReject.error } };
      state.createdProjects.push(Number((call.body as { project_id?: number }).project_id));
      const id = state.nextSessionId ?? 50;
      state.nextSessionId = id + 1;
      state.detail = sess({ id });
      state.messages = [];
      state.items = [item({ id, preview: null }), ...state.items];
      return { status: 201, body: { session: sess({ id }) } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/(\d+)\/messages$/.test(call.path)) {
      const content = String((call.body as { content?: string }).content ?? '');
      if (state.firstMsgReject) {
        return { status: state.firstMsgReject, body: { error: 'no_agent_online' } };
      }
      const sessionId = Number(call.path.split('/')[4]);
      state.sentFirst.push({ sessionId, content });
      const m = msg({ id: state.messages.length + 500, role: 'user', content, status: 'pending' });
      state.messages = [...state.messages, m];
      return { status: 201, body: { message: m } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  render(
    <AuthProvider client={new ApiClient()}>
      <ChatsPage />
    </AuthProvider>,
  );
  return { calls };
}

describe('ChatsPage（会话中心）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('列表渲染：项目名/状态徽标/预览/消息数；active 在前', async () => {
    const state: State = {
      items: [
        item({ id: 2, status: 'closed', preview: '已结束的讨论', message_count: 6, updated_at: '2026-12-22 10:00:00' }),
        item({ id: 1, preview: '想加导出功能', message_count: 3 }),
      ],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-list')).toBeInTheDocument());
    expect(screen.getAllByText('proj-a').length).toBe(2); // 两个会话同项目
    expect(screen.getByTestId('chats-status-1')).toHaveTextContent('进行中');
    expect(screen.getByTestId('chats-status-2')).toHaveTextContent('已结束');
    expect(screen.getByText('想加导出功能')).toBeInTheDocument();
    expect(screen.getByTestId('chats-count')).toHaveTextContent('1 个进行中 · 2 个会话');
  });

  it('空态：无会话时引导去新建任务聊一聊', async () => {
    harness({ items: [], detail: sess({ id: 1 }), messages: [], deleted: [], createdProjects: [], sentFirst: [] });
    await waitFor(() => expect(screen.getByTestId('chats-count')).toHaveTextContent('0 个会话'));
    expect(screen.getByText(/暂无会话/)).toBeInTheDocument();
  });

  it('选中 active 会话 → 面板加载可继续聊（输入框可用）+「结束会话」操作', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 1, preview: '聊聊' })],
      detail: sess({ id: 1 }),
      messages: [msg({ id: 10, role: 'user', content: '之前聊到一半' })],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-1'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(screen.getByText('之前聊到一半')).toBeInTheDocument();
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
    expect(screen.getByTestId('chats-end')).toBeInTheDocument();
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
  });

  it('「结束会话」→ DELETE 幂等关闭：状态转已结束、面板只读、「转为任务」出现', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 1, preview: '聊聊' })],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-1'));
    await waitFor(() => expect(screen.getByTestId('chats-end')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-end'));
    await waitFor(() => expect(state.deleted).toEqual([1]));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/chat/sessions/1')).toBe(true);
    });
    await waitFor(() => expect(screen.getByTestId('chats-to-task')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chat-input')).toBeDisabled());
  });

  it('closed 会话：只读（输入框禁用）+「转为任务」打开建任务对话框（会话注入 + 项目锁定）', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 3, status: 'closed', preview: '历史讨论', summary: { title: '报表导出', description: '支持 CSV' } })],
      detail: sess({ id: 3, status: 'closed' }),
      messages: [msg({ id: 20, role: 'agent', content: '方案已确认' })],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-3')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-3'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(screen.getByTestId('chat-input')).toBeDisabled();
    expect(screen.queryByTestId('chats-end')).toBeNull();

    await user.click(screen.getByTestId('chats-to-task'));
    await waitFor(() => expect(screen.getByTestId('new-task-dialog')).toBeInTheDocument());
    // 会话注入：对话框内沟通面板直接展开 + 「从对话生成」可用（closed 放宽）
    await waitFor(() => expect(screen.getByTestId('task-chat-summarize')).toBeInTheDocument());
    expect(screen.getAllByText('方案已确认').length).toBeGreaterThanOrEqual(1); // 会话页面板 + 对话框注入面板
    // 项目锁定为会话项目
    expect(screen.getByLabelText('项目')).toBeDisabled();
  });
});

describe('ChatsPage 新建会话（主题作为第一条消息）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
  });

  it('「新建会话」→ 表单（项目预选）→ 填主题提交 → 建会话 + 主题作首句发出 + 打开新会话', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());

    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-dialog')).toBeInTheDocument());
    // 项目预选首个项目
    expect(screen.getByTestId('chats-new-project')).toHaveValue('1');

    await user.type(screen.getByTestId('chats-new-topic'), '我想给报表页加导出功能');
    await user.click(screen.getByTestId('chats-new-submit'));

    await waitFor(() => expect(state.createdProjects).toEqual([1]));
    await waitFor(() => expect(state.sentFirst).toEqual([{ sessionId: 50, content: '我想给报表页加导出功能' }]));
    // 请求体：建会话带 project_id、消息带主题
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions')?.body).toEqual({ project_id: 1 });
    // 对话框关闭 + 新会话打开（面板渲染 + URL 直达）
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(window.location.hash).toBe('#/chats/50');
    // 首句在面板消息区可见（pending 态）
    await waitFor(() => expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('我想给报表页加导出功能'));
  });

  it('校验：主题为空提交 → 错误提示，不发任何请求；Enter 提交 / Shift+Enter 换行', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));

    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('请填写会话主题'));
    expect(state.createdProjects).toHaveLength(0);

    // Enter 触发提交（换行不触发）
    await user.type(screen.getByTestId('chats-new-topic'), '主题A{Shift>}{Enter}{/Shift}补充');
    expect(state.sentFirst).toHaveLength(0);
    await user.type(screen.getByTestId('chats-new-topic'), '{Enter}');
    await waitFor(() => expect(state.sentFirst).toEqual([{ sessionId: 50, content: '主题A\n补充' }]));
  });

  it('首句被拒（409 no_agent_online）→ 中文指引 + 表单保留；重试不重复建会话、只补发消息', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
      firstMsgReject: 409,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await user.type(screen.getByTestId('chats-new-topic'), '聊聊导出方案');
    await user.click(screen.getByTestId('chats-new-submit'));

    // 会话已建、首句被拒 → 错误指引可见、表单保留（主题不丢）
    await waitFor(() => expect(state.createdProjects).toEqual([1]));
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('当前项目暂无在线 Agent'));
    expect(screen.getByTestId('chats-new-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('chats-new-topic')).toHaveValue('聊聊导出方案');

    // Agent 恢复在线 → 重试：不再 POST /api/chat/sessions，只补发首句
    state.firstMsgReject = undefined;
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(state.sentFirst).toEqual([{ sessionId: 50, content: '聊聊导出方案' }]));
    expect(state.createdProjects).toHaveLength(1);
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
  });

  it('建会话被拒（429 chat_session_cap）→ 错误指引；取消关闭表单不残留', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
      createReject: { status: 429, error: 'chat_session_cap' },
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await user.type(screen.getByTestId('chats-new-topic'), '新主题');
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('活跃沟通会话过多'));
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toHaveLength(1);
    // 首句未发（会话都没建起来）
    expect(state.sentFirst).toHaveLength(0);

    await user.click(screen.getByTestId('chats-new-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
  });
});
