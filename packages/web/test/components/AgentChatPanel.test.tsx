import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { AgentChatPanel, type ChatSummarySettled } from '../../src/components/AgentChatPanel';
import { fakeApi } from '../helpers/fakeApi';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * Agent 沟通面板测试：轮询渲染 / 发送 / 思考态 / 错误指引 / 总结终态回调 / 重发 / 收起。
 * 轮询间隔注入 10ms 加速（真实定时器 + waitFor）。
 */

const session = (over: Partial<ChatSession> = {}): ChatSession => ({
  id: 1,
  project_id: 1,
  status: 'active',
  session_id: null,
  summary: null,
  created_at: '2026-12-21 08:00:00',
  updated_at: '2026-12-21 08:00:00',
  ...over,
});

const msg = (over: Partial<ChatMessage> & { id: number }): ChatMessage => ({
  role: 'user',
  kind: 'message',
  content: 'c',
  status: 'replied',
  error: null,
  created_at: '2026-12-21 08:00:00',
  ...over,
});

function renderPanel(props: Partial<ComponentProps<typeof AgentChatPanel>> = {}, state: { messages: ChatMessage[]; sess?: ChatSession } = { messages: [] }) {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
      return { status: 200, body: { session: state.sess ?? session(), messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/1/messages') {
      const m = msg({ id: state.messages.length + 100, role: 'user', content: String((call.body as { content?: string }).content ?? ''), status: 'pending' });
      state.messages = [...state.messages, m];
      return { status: 201, body: { message: m } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/1/summarize') {
      return { status: 201, body: { message_id: 99 } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  render(<AgentChatPanel session={state.sess ?? session()} pollIntervalMs={10} onClose={() => undefined} {...props} />);
  return { calls };
}

describe('AgentChatPanel 渲染与轮询', () => {
  it('空会话：引导提示；轮询后渲染用户/Agent 消息', async () => {
    const state = {
      messages: [msg({ id: 1, role: 'user', content: '我想加导出功能' }), msg({ id: 2, role: 'agent', content: 'CSV 还是 Excel？' })],
    };
    renderPanel({}, state);
    expect(screen.getByTestId('chat-panel')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('我想加导出功能'));
    expect(screen.getByTestId('chat-msg-agent')).toHaveTextContent('CSV 还是 Excel？');
    // 元回合行不直显
    expect(screen.queryByText('（总结请求）')).toBeNull();
  });

  it('pending 用户消息 → 思考态指示 + 发送禁用；Agent 回复到达轮询后思考态消失、恢复可发', async () => {
    const user = userEvent.setup();
    const state = { messages: [msg({ id: 1, role: 'user', content: 'q', status: 'pending' })] };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-pending')).toBeInTheDocument());
    // 输入非空仍禁用（pending 回合未消）——排除「输入为空」这一禁用原因的干扰
    await user.type(screen.getByTestId('chat-input'), 'x');
    expect(screen.getByTestId('chat-send')).toBeDisabled();
    // 模拟下一轮轮询：用户行 replied + agent 行到达
    state.messages = [msg({ id: 1, role: 'user', content: 'q' }), msg({ id: 2, role: 'agent', content: 'a' })];
    await waitFor(() => expect(screen.queryByTestId('chat-pending')).toBeNull());
    expect(screen.getByTestId('chat-send')).toBeEnabled();
  });

  it('轮询失败 → 连接异常提示（错误码转中文）', async () => {
    fakeApi(() => ({ status: 404, body: { error: 'not_found' } }));
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('chat-poll-error')).toHaveTextContent('沟通会话不存在或已被删除'));
  });
});

describe('AgentChatPanel 发送', () => {
  it('输入 + 发送按钮 → POST /messages（content）+ 消息上屏 + 输入清空', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const { calls } = renderPanel({}, state);
    await user.type(screen.getByTestId('chat-input'), '帮我看看导出方案');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages')).toBe(true));
    const post = calls.find((c) => c.path === '/api/chat/sessions/1/messages');
    expect(post?.body).toEqual({ content: '帮我看看导出方案' });
    await waitFor(() => expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('帮我看看导出方案'));
    expect(screen.getByTestId('chat-input')).toHaveValue('');
  });

  it('Enter 发送、Shift+Enter 换行不发送', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const { calls } = renderPanel({}, state);
    await user.type(screen.getByTestId('chat-input'), '第一行{Shift>}{Enter}{/Shift}第二行');
    expect(calls.filter((c) => c.path === '/api/chat/sessions/1/messages')).toHaveLength(0);
    await user.type(screen.getByTestId('chat-input'), '{Enter}');
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/chat/sessions/1/messages')).toHaveLength(1));
  });

  it('发送被拒（409 no_agent_online）→ 中文指引', async () => {
    const user = userEvent.setup();
    fakeApi((call) => {
      if (call.method === 'GET') return { status: 200, body: { session: session(), messages: [], last_id: null } };
      return { status: 409, body: { error: 'no_agent_online' } };
    });
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await user.type(screen.getByTestId('chat-input'), 'hi');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toHaveTextContent('当前项目暂无在线 Agent'));
  });

  it('失败消息 → 错误注记 + 重发按钮（重发再 POST 同内容）', async () => {
    const user = userEvent.setup();
    const state = { messages: [msg({ id: 5, role: 'user', content: '重发我', status: 'failed', error: 'timeout' })] };
    const { calls } = renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-msg-error')).toHaveTextContent('Agent 响应超时'));
    await user.click(screen.getByTestId('chat-resend'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages')).toHaveLength(1));
  });

  it('closed 会话：输入与发送禁用（历史只读）', async () => {
    renderPanel({ session: session({ status: 'closed' }) }, { messages: [], sess: session({ status: 'closed' }) });
    await waitFor(() => expect(screen.getByTestId('chat-input')).toBeDisabled());
    expect(screen.getByTestId('chat-input')).toHaveAttribute('placeholder', '会话已结束（已由其创建任务）');
  });

  it('会话在服务端被关（他端建任务）→ 轮询回写只读态（创建时快照仅初值）', async () => {
    renderPanel({}, { messages: [], sess: session({ status: 'closed' }) });
    await waitFor(() => expect(screen.getByTestId('chat-input')).toBeDisabled());
  });

  it('收起按钮 → onClose', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPanel({ onClose }, { messages: [] });
    await user.click(screen.getByTestId('chat-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('AgentChatPanel 总结终态监测', () => {
  it('summary 行到达（id > 请求行）→ onSummarySettled {ok:true, summary} 且只回调一次', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      sess: session({ summary: { title: '导出 CSV', description: '支持导出' } }),
      messages: [
        msg({ id: 1, role: 'user', content: 'q' }),
        msg({ id: 99, role: 'system', kind: 'summarize_request', content: '', status: 'replied' }),
        msg({ id: 100, role: 'system', kind: 'summary', content: '{"title":"导出 CSV"}', status: 'replied' }),
      ],
    };
    renderPanel({ summarizeFromId: 99, onSummarySettled }, state);
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledTimes(1));
    expect(onSummarySettled).toHaveBeenCalledWith({ ok: true, summary: { title: '导出 CSV', description: '支持导出' } });
  });

  it('请求行 failed → onSummarySettled {ok:false, error 中文指引}（parse_failed）', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      messages: [msg({ id: 99, role: 'system', kind: 'summarize_request', content: '', status: 'failed', error: 'parse_failed' })],
    };
    renderPanel({ summarizeFromId: 99, onSummarySettled }, state);
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledTimes(1));
    const arg = onSummarySettled.mock.calls[0][0] as ChatSummarySettled;
    expect(arg.ok).toBe(false);
    if (arg.ok) throw new Error('expected failed settlement');
    expect(arg.error).toContain('总结解析失败');
  });

  it('请求行 failed（busy 原因）→ 中文指引（升级维护窗口语义，非任务串行）', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      messages: [msg({ id: 99, role: 'system', kind: 'summarize_request', content: '', status: 'failed', error: 'busy' })],
    };
    renderPanel({ summarizeFromId: 99, onSummarySettled }, state);
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledTimes(1));
    const arg = onSummarySettled.mock.calls[0][0] as ChatSummarySettled;
    if (arg.ok) throw new Error('expected failed settlement');
    expect(arg.error).toContain('升级维护窗口');
    expect(arg.error).not.toContain('同仓库串行');
  });

  it('executor_error 带细节 → 中文前缀 + 细节回落', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      messages: [msg({ id: 99, role: 'system', kind: 'summarize_request', content: '', status: 'failed', error: 'executor_error: cli boom' })],
    };
    renderPanel({ summarizeFromId: 99, onSummarySettled }, state);
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledTimes(1));
    const arg = onSummarySettled.mock.calls[0][0] as ChatSummarySettled;
    if (arg.ok) throw new Error('expected failed settlement');
    expect(arg.error).toBe('Agent 执行失败：cli boom');
  });

  it('无进行中总结（summarizeFromId=null）→ 轮询见 summary 行也不回调', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      sess: session({ summary: { title: 't', description: 'd' } }),
      messages: [msg({ id: 100, role: 'system', kind: 'summary', content: '{}', status: 'replied' })],
    };
    renderPanel({ summarizeFromId: null, onSummarySettled }, state);
    await new Promise((r) => setTimeout(r, 60)); // 数个轮询周期
    expect(onSummarySettled).not.toHaveBeenCalled();
  });
});