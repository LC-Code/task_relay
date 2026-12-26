import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem, ChatSessionTaskRef } from '../../src/api/types';

/**
 * 会话头接续链条（T-80）：task_chain ≥2 → 链条渲染（链尾=当前绑定高亮、历史可点跳任务详情）；
 * 超 3 个折叠为「…」（悬停展示被折叠编号）；单绑定（<2）沿用原单任务链接（chats-bound-task）。
 */

function ref(publicId: string): ChatSessionTaskRef {
  return { public_id: publicId, status: 'done' };
}

function item(over: Partial<ChatSessionListItem> & { id: number }): ChatSessionListItem {
  return {
    project_id: 1,
    status: 'converted',
    summary: null,
    preview: null,
    message_count: 0,
    created_at: '2026-12-25 08:00:00',
    updated_at: '2026-12-25 09:00:00',
    ...over,
  };
}

function sess(over: Partial<ChatSession> & { id: number }): ChatSession {
  return {
    project_id: 1,
    status: 'converted',
    session_id: null,
    summary: null,
    created_at: '2026-12-25 08:00:00',
    updated_at: '2026-12-25 09:00:00',
    ...over,
  };
}

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return { role: 'user', kind: 'message', content: 'c', status: 'replied', error: null, created_at: '2026-12-25 08:30:00', ...over };
}

function harness(state: { items: ChatSessionListItem[]; detail: ChatSession; messages: ChatMessage[] }): { calls: FakeCall[] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') return { body: { sessions: state.items } };
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: state.detail, messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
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

describe('ChatsPage × 会话头接续链条（T-80）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
  });

  it('两代接续 converted 会话：链条渲染（T-7 → T-8），链尾当前绑定高亮，历史点击跳任务详情', async () => {
    const user = userEvent.setup();
    const chain = [ref('T-7'), ref('T-8')];
    harness({
      items: [item({ id: 1, task: { public_id: 'T-8', status: 'done' } })],
      detail: sess({ id: 1, task: { public_id: 'T-8', status: 'done' }, task_chain: chain }),
      messages: [msg({ id: 10 })],
    });
    await waitFor(() => expect(screen.getByTestId('chats-item-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-1'));
    await waitFor(() => expect(screen.getByTestId('chat-chain')).toBeInTheDocument());
    expect(screen.getByTestId('chat-chain-chip-T-7')).toHaveTextContent('T-7');
    const current = screen.getByTestId('chat-chain-chip-T-8');
    expect(current).toHaveTextContent('T-8');
    expect(current).toHaveClass('current');
    expect(screen.getByTestId('chat-chain-chip-T-7')).not.toHaveClass('current');
    // 历史可点：跳源任务详情
    await user.click(screen.getByTestId('chat-chain-chip-T-7'));
    await waitFor(() => expect(window.location.hash).toBe('#/task/T-7'));
    // 单绑定链接不重复渲染（链条已覆盖）
    expect(screen.queryByTestId('chats-bound-task')).toBeNull();
  });

  it('超 3 代折叠为「…」：仅最新两代可见，悬停展示被折叠编号序列', async () => {
    const user = userEvent.setup();
    const chain = [ref('T-3'), ref('T-4'), ref('T-5'), ref('T-6')];
    harness({
      items: [item({ id: 2, task: { public_id: 'T-6', status: 'done' } })],
      detail: sess({ id: 2, task: { public_id: 'T-6', status: 'done' }, task_chain: chain }),
      messages: [],
    });
    await waitFor(() => expect(screen.getByTestId('chats-item-2')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-2'));
    await waitFor(() => expect(screen.getByTestId('chat-chain')).toBeInTheDocument());
    expect(screen.getByText('…')).toHaveAttribute('title', '更早接续：T-3 → T-4');
    expect(screen.getByTestId('chat-chain-chip-T-5')).toBeInTheDocument();
    expect(screen.getByTestId('chat-chain-chip-T-6')).toHaveClass('current');
    expect(screen.queryByTestId('chat-chain-chip-T-3')).toBeNull();
    expect(screen.queryByTestId('chat-chain-chip-T-4')).toBeNull();
  });

  it('T-127：active + 绑定任务已终态（复活/终态分支）链条恒可见，状态按钮照旧', async () => {
    const user = userEvent.setup();
    const chain = [ref('T-7'), ref('T-8')];
    harness({
      items: [item({ id: 4, status: 'active', task: { public_id: 'T-8', status: 'done' } })],
      detail: sess({ id: 4, status: 'active', task: { public_id: 'T-8', status: 'done' }, task_chain: chain }),
      messages: [],
    });
    await waitFor(() => expect(screen.getByTestId('chats-item-4')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-4'));
    // 此前该分支（转为任务 + 结束会话）不渲染链条 → 链条整条消失；现恒可见
    await waitFor(() => expect(screen.getByTestId('chat-chain')).toBeInTheDocument());
    expect(screen.getByTestId('chat-chain-chip-T-7')).toHaveTextContent('T-7');
    expect(screen.getByTestId('chat-chain-chip-T-8')).toHaveClass('current');
    expect(screen.getByTestId('chats-to-task')).toBeInTheDocument(); // 状态按钮照旧
    // 历史节点可点跳
    await user.click(screen.getByTestId('chat-chain-chip-T-7'));
    await waitFor(() => expect(window.location.hash).toBe('#/task/T-7'));
  });

  it('T-127：closed 只读分支链条同样恒可见（无状态按钮）', async () => {
    const user = userEvent.setup();
    const chain = [ref('T-7'), ref('T-8')];
    harness({
      items: [item({ id: 5, status: 'closed', task: { public_id: 'T-8', status: 'done' } })],
      detail: sess({ id: 5, status: 'closed', task: { public_id: 'T-8', status: 'done' }, task_chain: chain }),
      messages: [],
    });
    await waitFor(() => expect(screen.getByTestId('chats-item-5')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-5'));
    await waitFor(() => expect(screen.getByTestId('chat-chain')).toBeInTheDocument());
    expect(screen.queryByTestId('chats-followup')).toBeNull();
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
  });

  it('单绑定（无链条）沿用 chats-bound-task 链接；active 空闲会话不渲染链条', async () => {
    const user = userEvent.setup();
    harness({
      items: [item({ id: 3, task: { public_id: 'T-9', status: 'done' } })],
      detail: sess({ id: 3, task: { public_id: 'T-9', status: 'done' } }),
      messages: [],
    });
    await waitFor(() => expect(screen.getByTestId('chats-item-3')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-3'));
    await waitFor(() => expect(screen.getByTestId('chats-bound-task')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-chain')).toBeNull();
  });
});
