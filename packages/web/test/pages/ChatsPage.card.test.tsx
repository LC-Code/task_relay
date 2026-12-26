/**
 * ChatsPage 会话卡片信息重排（T-115）：
 * 首行=主题（hub topic 直接显示）+ 未读角标（选中会话本地投影清零）；
 * 次行=项目 chip + 状态徽章 + 任务号互跳链接（点击跳任务不打开会话，span role=link 键盘可达）；
 * meta=相对时间（PC 弃带秒精确时间）；移动端 top 行未读角标 + 任务号。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';
import { stubMatchMedia } from '../helpers/mobile';
import type { ChatSession, ChatSessionListItem } from '../../src/api/types';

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

interface State {
  items: ChatSessionListItem[];
  detail: ChatSession;
}

function harness(state: State, opts: { mobile?: boolean; sessionId?: number | null } = {}): { calls: FakeCall[] } {
  if (opts.mobile) stubMatchMedia(true);
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') return { body: { sessions: state.items } };
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: state.detail, messages: [], last_id: null } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/read$/.test(call.path)) return { status: 204 };
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    return { status: 404, body: { error: 'not_found' } };
  });
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  render(
    <AuthProvider client={new ApiClient()}>
      <ChatsPage sessionId={opts.sessionId ?? null} />
    </AuthProvider>,
  );
  return { calls };
}

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '';
});

describe('ChatsPage 卡片重排（T-115）', () => {
  it('首行=主题（hub topic 直接显示，不回退 preview）+ 项目 chip 次行 + 相对时间（无带秒时间）', async () => {
    harness({
      detail: sess({ id: 1 }),
      items: [item({ id: 1, topic: '拆分 txflhub 任务收口方案', preview: '收到，已按两提交收口并推送', message_count: 18 })],
    });
    const card = await screen.findByTestId('chats-item-1');
    expect(within(card).getByTestId('chats-item-topic-1')).toHaveTextContent('拆分 txflhub 任务收口方案');
    expect(within(card).getByText('proj-a')).toBeInTheDocument();
    expect(within(card).getByTestId('chats-status-1')).toHaveTextContent('进行中');
    // 相对时间档位（分钟/小时/天/刚刚），无本地化带秒时间
    expect(card.textContent).toMatch(/(\d+ 分钟前|\d+ 小时前|\d+ 天前|刚刚)/);
    expect(card.textContent).not.toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  it('旧 hub 无 topic 字段 → 回退 preview 显示', async () => {
    harness({ detail: sess({ id: 1 }), items: [item({ id: 1, preview: '旧 hub 兜底预览' })] });
    const card = await screen.findByTestId('chats-item-1');
    expect(within(card).getByTestId('chats-item-topic-1')).toHaveTextContent('旧 hub 兜底预览');
  });

  it('空会话（无 topic 无 preview）→「（暂无消息）」占位且无预览行', async () => {
    harness({ detail: sess({ id: 1 }), items: [item({ id: 1 })] });
    const card = await screen.findByTestId('chats-item-1');
    expect(within(card).getByTestId('chats-item-topic-1')).toHaveTextContent('（暂无消息）');
    expect(card.querySelector('.chats-item-preview')).toBeNull();
  });

  it('绑定任务引用 → 任务号链接；点击跳任务详情且不打开会话', async () => {
    const user = userEvent.setup();
    harness({
      detail: sess({ id: 1 }),
      items: [item({ id: 1, topic: 'T', task: { public_id: 'T-42', status: 'done' } })],
    });
    const link = await screen.findByTestId('chats-item-task-1');
    expect(link).toHaveTextContent('T-42');
    await user.click(link);
    expect(window.location.hash).toBe('#/task/T-42');
  });

  it('任务号链接键盘可达（Enter 激活）', async () => {
    const user = userEvent.setup();
    harness({ detail: sess({ id: 1 }), items: [item({ id: 1, task: { public_id: 'T-7', status: 'running' } })] });
    const link = await screen.findByTestId('chats-item-task-1');
    link.focus();
    await user.keyboard('{Enter}');
    expect(window.location.hash).toBe('#/task/T-7');
  });

  it('未读角标：unread_count>0 显示计数；0 隐藏；>99 折叠 99+', async () => {
    harness({ detail: sess({ id: 1 }), items: [item({ id: 1, unread_count: 3 }), item({ id: 2, unread_count: 0 })] });
    expect(await screen.findByTestId('chats-item-unread-1')).toHaveTextContent('3');
    expect(screen.queryByTestId('chats-item-unread-2')).toBeNull();
    cleanup();
    harness({ detail: sess({ id: 1 }), items: [item({ id: 1, unread_count: 120 })] });
    expect(await screen.findByTestId('chats-item-unread-1')).toHaveTextContent('99+');
  });

  it('选中会话未读数本地清零（打开即已读的即时投影）', async () => {
    const user = userEvent.setup();
    harness({ detail: sess({ id: 1 }), items: [item({ id: 1, unread_count: 3 })] });
    expect(await screen.findByTestId('chats-item-unread-1')).toBeInTheDocument();
    await user.click(screen.getByTestId('chats-item-1'));
    await waitFor(() => expect(screen.queryByTestId('chats-item-unread-1')).toBeNull());
  });

  it('路由注入打开会话（sessionId 深链）→ 未读投影清零', async () => {
    localStorage.clear();
    harness({ detail: sess({ id: 1 }), items: [item({ id: 1, unread_count: 2 })], }, { sessionId: 1 });
    await waitFor(() => {
      expect(screen.queryByTestId('chats-item-unread-1')).toBeNull();
    });
  });

  it('移动端：top 行未读角标 + 任务号链接；meta 相对时间', async () => {
    harness(
      { detail: sess({ id: 1 }), items: [item({ id: 1, topic: '移动端主题', unread_count: 2, task: { public_id: 'T-9', status: 'done' } })] },
      { mobile: true },
    );
    const card = await screen.findByTestId('chats-item-1');
    expect(within(card).getByTestId('chats-item-unread-1')).toHaveTextContent('2');
    expect(within(card).getByTestId('chats-item-task-1')).toHaveTextContent('T-9');
    expect(within(card).getByTestId('chats-item-topic-1')).toHaveTextContent('移动端主题');
  });
});
