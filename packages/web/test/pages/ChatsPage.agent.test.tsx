/**
 * T-135 会话卡片紧凑三行 + 新建会话指定 Agent（jsdom）：
 *  - 卡片次行「项目 Name · Agent Name」；agent 为 NULL/缺省不显示 agent 段且无布局错乱；
 *  - 新建会话表单：多在线显示选择器且指定生效；单在线自动绑定隐藏选择器；零在线隐藏（系统自选）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { agent, project } from '../helpers/fixtures';
import type { ChatSession, ChatSessionListItem } from '../../src/api/types';

function item(over: Partial<ChatSessionListItem> & { id: number }): ChatSessionListItem {
  return {
    project_id: 1,
    status: 'active',
    summary: null,
    preview: null,
    message_count: 3,
    topic: '主题',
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

interface HarnessOpts {
  items?: ChatSessionListItem[];
  /** GET /api/agents 响应：agents 数组或 404（拉取失败 → 选择器隐藏） */
  agents?: unknown[] | 'error';
}

function harness(opts: HarnessOpts = {}): { calls: FakeCall[] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') return { body: { sessions: opts.items ?? [] } };
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: sess({ id: 1 }), messages: [], last_id: null } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/read$/.test(call.path)) return { status: 204 };
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    if (call.method === 'GET' && call.path === '/api/agents') {
      return opts.agents === 'error' ? { status: 500, body: { error: 'boom' } } : { body: { agents: opts.agents ?? [] } };
    }
    if (call.method === 'POST' && call.path.split('?')[0] === '/api/chat/sessions') {
      return { status: 201, body: { session: sess({ id: 7 }), message: { id: 1, role: 'user', kind: 'message', content: 't', status: 'replied', created_at: '2026-12-23 09:00:00' } } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  render(
    <AuthProvider client={new ApiClient()}>
      <ChatsPage sessionId={null} />
    </AuthProvider>,
  );
  return { calls };
}

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '';
});

describe('T-135 卡片次行名称与 agent 展示', () => {
  it('agent_name 存在 → 次行「项目 · Agent」；缺省/NULL → 仅项目名无 agent 段', async () => {
    harness({
      items: [item({ id: 1, agent_id: 10, agent_name: 'agent-x' }), item({ id: 2, agent_id: null, agent_name: null }), item({ id: 3 })],
    });
    const c1 = await screen.findByTestId('chats-item-1');
    expect(within(c1).getByTestId('chats-item-names-1')).toHaveTextContent('proj-a · agent-x');
    const c2 = within(screen.getByTestId('chats-item-2')).getByTestId('chats-item-names-2');
    expect(c2).toHaveTextContent('proj-a');
    expect(c2.textContent).not.toContain('·');
    // 旧 hub 缺字段（undefined）同构不炸
    const c3 = within(screen.getByTestId('chats-item-3')).getByTestId('chats-item-names-3');
    expect(c3).toHaveTextContent('proj-a');
    cleanup();
  });

  it('预览一行渲染（hub 净化后纯文本直显）', async () => {
    harness({ items: [item({ id: 1, preview: '任务: 收口方案 列表项' })] });
    const card = await screen.findByTestId('chats-item-1');
    expect(card.querySelector('.chats-item-preview')?.textContent).toBe('任务: 收口方案 列表项');
  });
});

describe('T-135 新建会话指定 Agent 选择器', () => {
  it('多在线 → 显示选择器；指定后提交 body 携带 agent_id', async () => {
    const user = userEvent.setup();
    const { calls } = harness({
      agents: [agent({ id: 10, name: 'agent-x' }), agent({ id: 11, name: 'agent-y' })],
    });
    await user.click(screen.getByTestId('chats-new'));
    const select = await screen.findByTestId('chats-new-agent-select');
    expect(select).toBeInTheDocument();
    await user.selectOptions(select, '11');
    await user.type(screen.getByTestId('chats-new-topic'), '主题');
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toBe(true));
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions')?.body as Record<string, unknown>;
    expect(body.agent_id).toBe(11);
  });

  it('单在线 → 自动绑定隐藏选择器；提交 body 携带该 Agent', async () => {
    const user = userEvent.setup();
    const { calls } = harness({ agents: [agent({ id: 10, name: 'agent-x' })] });
    await user.click(screen.getByTestId('chats-new'));
    expect(await screen.findByTestId('chats-new-agent-auto-hint')).toHaveTextContent('agent-x');
    expect(screen.queryByTestId('chats-new-agent-select')).toBeNull();
    await user.type(screen.getByTestId('chats-new-topic'), '主题');
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toBe(true));
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions')?.body as Record<string, unknown>;
    expect(body.agent_id).toBe(10);
  });

  it('零在线（或拉取失败）→ 选择器隐藏；提交不带 agent_id（系统自选）', async () => {
    const user = userEvent.setup();
    const { calls } = harness({ agents: 'error' });
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-topic')).toBeInTheDocument());
    // 拉取失败静默：选择器与自动绑定提示均不出现
    expect(screen.queryByTestId('chats-new-agent-select')).toBeNull();
    expect(screen.queryByTestId('chats-new-agent-auto-hint')).toBeNull();
    await user.type(screen.getByTestId('chats-new-topic'), '主题');
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toBe(true));
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions')?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('agent_id');
  });
});