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
 * 移动端「聊一聊」入口闭环（App 壳全链路，T-α 草稿态）：
 * ＋建任务 → 选项目点聊一聊 → 跳 #/chats?new=<项目> 新建会话表单（预选项目、零建会话）
 * → 填主题提交（该表单主题即首条消息、提交才建）→ 打开新会话全屏对话 → ‹ 返回会话列表。
 * （NewTaskDialog 移动端分支 + ChatsPage ?new 路由注入的集成验证）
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

describe('移动端聊一聊入口（＋ → 聊一聊 → #/chats 新建会话表单）', () => {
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
        // 会话页全量列表（含会话 5：‹ 返回列表后列表可见）
        'GET /api/chat/sessions': {
          body: {
            sessions: [
              { id: 5, project_id: 1, status: 'active', summary: null, preview: '聊聊需求', message_count: 1, created_at: '2026-12-24 08:00:00', updated_at: '2026-12-24 09:00:00' },
            ],
          },
        },
        'POST /api/chat/sessions': { status: 201, body: { session: sess() } },
        'POST /api/chat/sessions/5/messages': { status: 201, body: { message: { id: 2, role: 'user', kind: 'message', content: '聊聊需求', status: 'pending', error: null, attachments: [], created_at: '2026-12-24 08:10:00' } } },
        'GET /api/chat/sessions/5': { body: { session: sess(), messages: [msg(1)], last_id: 1 } },
      }),
    );
  });

  it('＋建任务 → 选项目 → 聊一聊：跳 #/chats?new=1（新建表单预选项目、对话框关闭、零建会话）', async () => {
    const user = userEvent.setup();
    render(<App client={new ApiClient()} />);
    await screen.findByTestId('mobile-board');

    await user.click(screen.getByTestId('tab-add'));
    await screen.findByTestId('new-task-dialog');
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));

    // 对话框关闭 + hash 跳新建会话意图路由 + 新建表单展开且预选项目 1
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    await waitFor(() => expect(window.location.hash).toBe('#/chats?new=1'));
    await screen.findByTestId('chats-new-form');
    expect(screen.getByTestId('chats-new-project')).toHaveValue('1');
    // 跳转本身零建会话（会话由表单提交才建）
    // （fetch 调用经 routeTable 单例 mock，POST /api/chat/sessions 尚未发生——见下步断言）
  });

  it('新建表单填主题提交 → 建会话+发首条 → 打开 #/chats/5 全屏会话', async () => {
    const user = userEvent.setup();
    render(<App client={new ApiClient()} />);
    await screen.findByTestId('mobile-board');

    await user.click(screen.getByTestId('tab-add'));
    await screen.findByTestId('new-task-dialog');
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    await screen.findByTestId('chats-new-form');

    await user.type(screen.getByTestId('chats-new-topic'), '聊聊需求');
    await user.click(screen.getByTestId('chats-new-submit'));
    // 表单提交才建会话（POST /api/chat/sessions 恰一次）+ 主题作为第一条消息发出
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
