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
    harness({ items: [], detail: sess({ id: 1 }), messages: [], deleted: [] });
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
