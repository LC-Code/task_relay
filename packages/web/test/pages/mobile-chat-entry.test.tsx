import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../src/App';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { MockWebSocket } from '../helpers/mockSocket';
import { fakeApi, routeTable } from '../helpers/fakeApi';
import { stubMatchMedia } from '../helpers/mobile';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * 移动端「聊一聊」入口闭环（App 壳全链路）：
 * ＋建任务 → 选项目点聊一聊 → 跳 #/chats/:id 全屏会话 + 对话框关闭 → ‹ 返回会话列表。
 * （NewTaskDialog 移动端分支 + ChatsPage 路由注入选中的集成验证）
 */

function installWs(): void {
  MockWebSocket.reset();
  vi.stubGlobal('WebSocket', MockWebSocket);
}

function sess(): ChatSession {
  return { id: 5, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-24 08:00:00', updated_at: '2026-12-24 08:00:00' };
}

function msg(id: number): ChatMessage {
  return { id, role: 'agent', kind: 'message', content: '你好，先聊聊需求', status: 'replied', error: null, created_at: '2026-12-24 08:30:00' };
}

describe('移动端聊一聊入口（＋ → 聊一聊 → #/chats/:id 全屏会话）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    installWs();
    stubMatchMedia(true);
    localStorage.setItem(TOKEN_KEY, 'tok');
    fakeApi(
      routeTable({
        'GET /api/auth/me': { body: { user: { id: 1, email: 'a@b.co', name: 'A', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } } },
        'POST /api/ws/ticket': { body: { ticket: 'tk-m', expires_in: 30 } },
        'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-9', status: 'running', num_turns: 3 })] } },
        'GET /api/notifications': { body: { notifications: [], unread_count: 0 } },
        // 带查询 = 对话框恢复接续探测（项目过滤）→ 空 → 走新建；无查询 = 会话页全量列表
        'GET /api/chat/sessions': (call) =>
          call.path.includes('?')
            ? { body: { sessions: [] } }
            : {
                body: {
                  sessions: [
                    { id: 5, project_id: 1, status: 'active', summary: null, preview: '聊聊需求', message_count: 1, created_at: '2026-12-24 08:00:00', updated_at: '2026-12-24 09:00:00' },
                  ],
                },
              },
        'POST /api/chat/sessions': { status: 201, body: { session: sess() } },
        'GET /api/chat/sessions/5': { body: { session: sess(), messages: [msg(1)], last_id: 1 } },
      }),
    );
  });

  it('＋建任务 → 选项目 → 聊一聊：创建会话、关闭对话框、进入 #/chats/5 全屏会话', async () => {
    const user = userEvent.setup();
    render(<App client={new ApiClient()} />);
    await screen.findByTestId('mobile-board');

    await user.click(screen.getByTestId('tab-add'));
    await screen.findByTestId('new-task-dialog');
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));

    // 对话框关闭 + hash 跳转会话路由 + 移动端全屏会话（返回头 + 面板 + 消息）
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    await waitFor(() => expect(window.location.hash).toBe('#/chats/5'));
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.getByTestId('chats-mobile-back')).toBeInTheDocument();
    await screen.findByText('你好，先聊聊需求', { selector: '.chat-msg *, .chat-msg' });
    // 会话 Tab 高亮（路由仍属 chats）
    expect(screen.getByTestId('tab-chats')).toHaveAttribute('aria-current', 'page');
  });

  it('全屏会话 ‹ → 返回会话列表（#/chats），底部 Tab 仍在会话页', async () => {
    const user = userEvent.setup();
    render(<App client={new ApiClient()} />);
    await screen.findByTestId('mobile-board');
    window.location.hash = '#/chats/5';
    await screen.findByTestId('chats-mobile-detail');

    await user.click(screen.getByTestId('chats-mobile-back'));
    await waitFor(() => expect(window.location.hash).toBe('#/chats'));
    await screen.findByTestId('chats-list');
    expect(screen.queryByTestId('chats-mobile-detail')).toBeNull();
    expect(screen.getByTestId('tab-chats')).toHaveAttribute('aria-current', 'page');
  });
});
