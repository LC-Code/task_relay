import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { fakeApi } from '../helpers/fakeApi';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * 新建任务对话框 × 需求沟通聊天集成：
 * 聊一聊开合 / 项目锁定 / 消息往返（模拟 agent 回复）/ 从对话生成回填 / 提交携带 chat_session_id。
 * 轮询间隔注入 10ms；agent 回复与总结产物经 setTimeout 模拟异步到达。
 */

const POLL_MS = 10;

function session(over: Partial<ChatSession> = {}): ChatSession {
  return {
    id: 1,
    project_id: 1,
    status: 'active',
    session_id: null,
    summary: null,
    created_at: '2026-12-21 08:00:00',
    updated_at: '2026-12-21 08:00:00',
    ...over,
  };
}

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return {
    role: 'user',
    kind: 'message',
    content: 'c',
    status: 'replied',
    error: null,
    created_at: '2026-12-21 08:00:00',
    ...over,
  };
}

interface HarnessState {
  messages: ChatMessage[];
  sess: ChatSession;
  taskBody: Record<string, unknown> | null;
  sessionCreateStatus: number;
  sessionCreateError: string;
  /** 项目内已有 active 会话列表（T-63 恢复接续用；默认空 → 走新建） */
  activeSessions: Array<{ id: number; project_id: number; status: 'active' }>;
  /** DELETE 会话调用计数（卸载不删除断言用） */
  deleteCalls: number;
}

function harness(): { calls: ReturnType<typeof fakeApi>['calls']; state: HarnessState } {
  const state: HarnessState = {
    messages: [],
    sess: session(),
    taskBody: null,
    sessionCreateStatus: 201,
    sessionCreateError: 'chat_session_cap',
    activeSessions: [],
    deleteCalls: 0,
  };
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return { status: 200, body: { sessions: state.activeSessions } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      if (state.sessionCreateStatus !== 201) return { status: state.sessionCreateStatus, body: { error: state.sessionCreateError } };
      state.sess = session({ id: 1, project_id: Number((call.body as { project_id: number }).project_id) });
      return { status: 201, body: { session: state.sess } };
    }
    if (call.method === 'DELETE' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      state.deleteCalls += 1;
      state.sess = { ...state.sess, status: 'closed' };
      return { status: 204 };
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { status: 200, body: { session: state.sess, messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/1/messages') {
      const content = String((call.body as { content?: string }).content ?? '');
      const m = msg({ id: state.messages.length + 10, role: 'user', content, status: 'pending' });
      state.messages.push(m);
      // 模拟 Agent 异步回复（下一轮轮询可见）
      setTimeout(() => {
        m.status = 'replied';
        state.messages.push(msg({ id: state.messages.length + 10, role: 'agent', content: `回复：${content}`, status: 'replied' }));
      }, 150);
      return { status: 201, body: { message: m } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/1/summarize') {
      const req = msg({ id: 90, role: 'system', kind: 'summarize_request', content: '', status: 'pending' });
      state.messages.push(req);
      setTimeout(() => {
        req.status = 'replied';
        state.messages.push(msg({ id: 91, role: 'system', kind: 'summary', content: '{"title":"导出 CSV 报表"}', status: 'replied' }));
        state.sess = session({
          id: 1,
          project_id: state.sess.project_id,
          summary: { title: '导出 CSV 报表', description: '任务列表支持一键导出 CSV' },
        });
      }, 150);
      return { status: 201, body: { message_id: 90 } };
    }
    if (call.method === 'POST' && call.path === '/api/tasks') {
      state.taskBody = call.body as Record<string, unknown>;
      return { status: 201, body: { task: task({ public_id: 'T-88' }) } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  return { calls, state };
}

function renderDialog() {
  const h = harness();
  const onCreated = (): void => undefined;
  render(
    <NewTaskDialog
      projects={[project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })]}
      onClose={() => undefined}
      onCreated={onCreated}
      chatPollIntervalMs={POLL_MS}
    />,
  );
  return h;
}

async function openChat(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.selectOptions(screen.getByLabelText('项目'), '1');
  await user.click(screen.getByTestId('task-chat-open'));
  await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
}

describe('NewTaskDialog × 聊一聊', () => {
  it('未选项目点聊一聊 → 表单错误提示，不发起会话', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('请先选择项目再发起沟通'));
    expect(calls.some((c) => c.path === '/api/chat/sessions')).toBe(false);
    expect(screen.queryByTestId('chat-panel')).toBeNull();
  });

  it('选项目后聊一聊 → 创建会话 + 面板展开 + 项目锁定 + 描述上方出现生成行', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await openChat(user);
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toHaveLength(1);
    expect(calls.find((c) => c.path === '/api/chat/sessions')?.body).toEqual({ project_id: 1 });
    expect(screen.getByTestId('task-project')).toBeDisabled();
    expect(screen.getByTestId('task-chat-gen-row')).toBeInTheDocument();
    expect(screen.getByTestId('task-chat-summarize')).toBeEnabled();
    // 按钮切换为收起语义
    expect(screen.getByTestId('task-chat-open')).toHaveTextContent('收起沟通');
  });

  it('收起/再展开：会话保留（不重复创建），面板隐藏与恢复', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await openChat(user);
    await user.click(screen.getByTestId('task-chat-open')); // 收起
    await waitFor(() => expect(screen.queryByTestId('chat-panel')).toBeNull());
    await user.click(screen.getByTestId('task-chat-open')); // 再展开
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(calls.filter((c) => c.path === '/api/chat/sessions')).toHaveLength(1);
  });

  it('会话创建失败（429 上限）→ 错误码转中文指引', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.sessionCreateStatus = 429;
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(document.querySelector('.server-error')).toHaveTextContent('活跃沟通会话过多'));
  });

  it('消息往返：发送 → 思考态 → Agent 回复上屏', async () => {
    const user = userEvent.setup();
    renderDialog();
    await openChat(user);
    await user.type(screen.getByTestId('chat-input'), '想要导出功能');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-pending')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chat-messages')).toHaveTextContent('回复：想要导出功能'));
    await waitFor(() => expect(screen.queryByTestId('chat-pending')).toBeNull());
  });

  it('从对话生成：总结终态 → 标题/描述回填 + 成功提示', async () => {
    const user = userEvent.setup();
    renderDialog();
    await openChat(user);
    await user.type(screen.getByTestId('chat-input'), '导出报表要 CSV');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-messages')).toHaveTextContent('回复：导出报表要 CSV'));
    await user.click(screen.getByTestId('task-chat-summarize'));
    await waitFor(() => expect(screen.getByTestId('task-chat-gen-hint')).toHaveTextContent('Agent 正在总结对话'));
    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue('导出 CSV 报表'));
    expect(screen.getByLabelText('描述')).toHaveValue('任务列表支持一键导出 CSV');
    await waitFor(() => expect(screen.getByTestId('task-chat-gen-hint')).toHaveTextContent('已回填标题与描述'));
    expect(screen.getByTestId('task-chat-summarize')).toBeEnabled();
  });

  it('提交携带 chat_session_id（沟通上下文随任务下发）', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await openChat(user);
    await user.type(screen.getByLabelText('标题'), '导出 CSV 报表');
    await user.type(screen.getByLabelText('描述'), '支持一键导出');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    const body = calls.find((c) => c.path === '/api/tasks')?.body as Record<string, unknown>;
    expect(body).toMatchObject({ project_id: 1, title: '导出 CSV 报表', description: '支持一键导出', chat_session_id: 1 });
  });

  it('无聊天会话提交：body 不含 chat_session_id（compact 剔除）', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '2');
    await user.type(screen.getByLabelText('标题'), 'plain');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/tasks')).toBe(true));
    const body = calls.find((c) => c.path === '/api/tasks')?.body as Record<string, unknown>;
    expect('chat_session_id' in body).toBe(false);
    expect(screen.queryByTestId('task-chat-gen-row')).toBeNull();
  });

  it('接续入口（followupSource 预填编号）开聊 → 建会话携带 followup_of', async () => {
    const user = userEvent.setup();
    const { calls } = harness();
    render(
      <NewTaskDialog
        projects={[project({ id: 1, name: 'proj-a' })]}
        onClose={() => undefined}
        onCreated={() => undefined}
        chatPollIntervalMs={POLL_MS}
        followupSource={{ publicId: 'T-7', title: '源任务', description: '源描述', projectId: 1 }}
      />,
    );
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(calls.find((c) => c.path === '/api/chat/sessions')?.body).toEqual({ project_id: 1, followup_of: 'T-7' });
  });

  it('手动填接续编号后开聊 → followup_of 携带输入值', async () => {
    const user = userEvent.setup();
    const { calls } = harness();
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByTestId('task-followup'), 'T-9');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(calls.find((c) => c.path === '/api/chat/sessions')?.body).toEqual({ project_id: 1, followup_of: 'T-9' });
  });

  it('无编号开聊 → body 不含 followup_of 键（普通新建聊天行为不变）', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await openChat(user);
    const body = calls.find((c) => c.path === '/api/chat/sessions')?.body as Record<string, unknown>;
    expect(body).toEqual({ project_id: 1 });
    expect('followup_of' in body).toBe(false);
  });

  it('建会话 404 source_not_found（接续编号无效）→ 错误码转中文指引', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.sessionCreateStatus = 404;
    h.state.sessionCreateError = 'source_not_found';
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByTestId('task-followup'), 'T-999');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(document.querySelector('.server-error')).toHaveTextContent('接续任务编号不存在'));
    expect(screen.queryByTestId('chat-panel')).toBeNull();
  });
});

describe('NewTaskDialog × 聊一聊（T-63 会话中心行为）', () => {
  it('同项目已有 active 会话 → 点聊一聊恢复接续（GET 详情），不新建', async () => {
    const user = userEvent.setup();
    const h = harness();
    // 预置项目 1 的 active 会话（id=7）
    h.state.activeSessions = [{ id: 7, project_id: 1, status: 'active' }];
    h.state.sess = session({ id: 7, project_id: 1 });
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    // 恢复 = GET /api/chat/sessions/7（详情路由命中 id=7 的 harness state.sess）；无 POST 创建
    expect(h.calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toBe(false);
    expect(h.calls.some((c) => c.method === 'GET' && c.path.startsWith('/api/chat/sessions?'))).toBe(true);
  });

  it('「新开沟通」显式入口：已有会话时点新开 → POST 创建新会话并切换', async () => {
    const user = userEvent.setup();
    const h = harness();
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    await user.click(screen.getByTestId('task-chat-new'));
    await waitFor(() => {
      expect(h.calls.filter((c) => c.method === 'POST' && c.path === '/api/chat/sessions').length).toBe(2);
    });
  });

  it('关闭对话框不再删除会话（卸载无 DELETE 调用）——进行中会话由会话页找回', async () => {
    const user = userEvent.setup();
    const h = harness();
    const { unmount } = render(
      <NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />,
    );
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    unmount();
    await new Promise((r) => setTimeout(r, 60));
    expect(h.state.deleteCalls).toBe(0);
  });
});
