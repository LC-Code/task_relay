import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { stubMatchMedia } from '../helpers/mobile';
import { project } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/** 移动端会话页（设计稿④⑤）：列表页与全屏对话页互斥切换，‹ 返回列表。 */

function item(over: Partial<ChatSessionListItem> & { id: number }): ChatSessionListItem {
  return {
    project_id: 1,
    status: 'active',
    summary: null,
    preview: 'preview-a',
    message_count: 3,
    created_at: '2026-12-24 08:00:00',
    updated_at: '2026-12-24 09:00:00',
    ...over,
  };
}

function sess(over: Partial<ChatSession> & { id: number }): ChatSession {
  return { project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-24 08:00:00', updated_at: '2026-12-24 09:00:00', ...over };
}

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return { role: 'agent', kind: 'message', content: 'hello', status: 'replied', error: null, created_at: '2026-12-24 08:30:00', ...over };
}

function harness(detail: ChatSession): { calls: FakeCall[] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return { body: { sessions: [item({ id: 11 }), item({ id: 12, status: 'closed', preview: 'preview-b' })] } };
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: detail, messages: [msg({ id: 1 })], last_id: 1 } };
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

describe('ChatsPage 移动端（列表 ↔ 全屏对话）', () => {
  beforeEach(() => {
    localStorage.clear();
    stubMatchMedia(true);
  });

  it('列表页单列渲染会话卡；无右列详情面板', async () => {
    harness(sess({ id: 11 }));
    const list = await screen.findByTestId('chats-list');
    expect(list).toHaveClass('m-full');
    expect(screen.getByTestId('chats-item-11')).toBeInTheDocument();
    expect(screen.getByTestId('chats-status-12')).toHaveTextContent('已结束');
    expect(screen.queryByTestId('chats-detail')).toBeNull();
  });

  it('点会话 → 全屏对话（返回头 + 面板）；‹ 返回列表', async () => {
    harness(sess({ id: 11 }));
    await screen.findByTestId('chats-list');
    await userEvent.setup().click(screen.getByTestId('chats-item-11'));

    const detail = await screen.findByTestId('chats-mobile-detail');
    expect(detail).toBeInTheDocument();
    expect(screen.queryByTestId('chats-list')).toBeNull();
    expect(screen.getByTestId('chats-mobile-back')).toBeInTheDocument();

    await screen.findByText('hello', { selector: '.chat-msg *, .chat-msg' });
    await userEvent.setup().click(screen.getByTestId('chats-mobile-back'));
    await waitFor(() => expect(screen.getByTestId('chats-list')).toBeInTheDocument());
    expect(screen.queryByTestId('chats-mobile-detail')).toBeNull();
  });

  it('closed 会话全屏头显示「转为任务」入口（设计稿⑤闭环）', async () => {
    harness(sess({ id: 12, status: 'closed' }));
    await screen.findByTestId('chats-list');
    await userEvent.setup().click(screen.getByTestId('chats-item-12'));
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.getByTestId('chats-to-task')).toBeInTheDocument();
  });

  it('全屏对话打开期间背景滚动容器锁定，返回后恢复（滚动链穿透修复）', async () => {
    const main = document.createElement('div');
    main.className = 'mobile-main';
    document.body.appendChild(main);
    try {
      harness(sess({ id: 11 }));
      await screen.findByTestId('chats-list');
      expect(main.style.overflow).toBe('');

      await userEvent.setup().click(screen.getByTestId('chats-item-11'));
      await screen.findByTestId('chats-mobile-detail');
      expect(main.style.overflow).toBe('hidden');

      await userEvent.setup().click(screen.getByTestId('chats-mobile-back'));
      await waitFor(() => expect(screen.getByTestId('chats-list')).toBeInTheDocument());
      expect(main.style.overflow).toBe('');
    } finally {
      main.remove();
    }
  });
});
