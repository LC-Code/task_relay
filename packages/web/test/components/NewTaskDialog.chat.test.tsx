import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { fakeApi } from '../helpers/fakeApi';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * 新建任务对话框 × 需求沟通聊天集成（T-α 草稿态）：
 * 点聊一聊只开合面板（零建会话）；首条消息经原子建会话接口（POST first_message）才落库；
 * 首条发出前项目可切换、发出后锁定；失败重试幂等（快照对账绑定既有会话不重复建）；
 * 消息往返（模拟 agent 回复）/ 从对话生成回填 / 提交携带 chat_session_id。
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
  /** POST /api/chat/sessions 状态（失败注入用） */
  sessionCreateStatus: number;
  sessionCreateError: string;
  /** 项目内已有 active 会话列表（草稿态轻提示 + 幂等对账用；默认空） */
  activeSessions: Array<{ id: number; project_id: number; status: 'active' }>;
  /** create 调用时是否模拟「服务端已建但响应失败」：POST 落库进 activeSessions 但返回错误 */
  createSucceedsSilently: boolean;
  /** DELETE 会话调用计数（卸载不删除断言用） */
  deleteCalls: number;
  /** POST /api/chat/sessions 调用体列表 */
  createBodies: Array<Record<string, unknown>>;
}

function harness(): { calls: ReturnType<typeof fakeApi>['calls']; state: HarnessState } {
  const state: HarnessState = {
    messages: [],
    sess: session(),
    taskBody: null,
    sessionCreateStatus: 201,
    sessionCreateError: 'chat_session_cap',
    activeSessions: [],
    createSucceedsSilently: false,
    deleteCalls: 0,
    createBodies: [],
  };
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return { status: 200, body: { sessions: state.activeSessions } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      state.createBodies.push(call.body as Record<string, unknown>);
      const body = call.body as { project_id: number; first_message?: { content?: string } };
      const first = body.first_message ? String(body.first_message.content ?? '') : null;
      if (state.createSucceedsSilently) {
        // 模拟网络层失败但服务端已受理：会话已落库（activeSessions 出现新行），响应却失败
        state.sess = session({ id: 9, project_id: body.project_id });
        state.activeSessions = [...state.activeSessions, { id: 9, project_id: body.project_id, status: 'active' }];
        return { status: 502, body: { error: 'network_failed' } };
      }
      if (state.sessionCreateStatus !== 201) return { status: state.sessionCreateStatus, body: { error: state.sessionCreateError } };
      state.sess = session({ id: 1, project_id: body.project_id });
      if (first === null) return { status: 201, body: { session: state.sess } };
      // 原子建会话：首条消息随会话落库（pending）+ 模拟 Agent 异步回复
      const m = msg({ id: state.messages.length + 10, role: 'user', content: first, status: 'pending' });
      state.messages.push(m);
      setTimeout(() => {
        m.status = 'replied';
        state.messages.push(msg({ id: state.messages.length + 10, role: 'agent', content: `回复：${first}`, status: 'replied' }));
      }, 150);
      return { status: 201, body: { session: state.sess, message: m } };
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

/** 打开草稿态面板（选项目 1 + 点聊一聊；不建会话） */
async function openDraft(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.selectOptions(screen.getByLabelText('项目'), '1');
  await user.click(screen.getByTestId('task-chat-open'));
  await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
}

/** 草稿态发出首条消息（建会话 + 绑定） */
async function sendFirst(user: ReturnType<typeof userEvent.setup>, content: string): Promise<void> {
  await user.type(screen.getByTestId('chat-input'), content);
  await user.click(screen.getByTestId('chat-send'));
  await waitFor(() => expect(screen.getByTestId('task-chat-gen-row')).toBeInTheDocument());
}

describe('NewTaskDialog × 聊一聊（T-α 草稿态）', () => {
  it('未选项目点聊一聊 → 面板照开（草稿态）：输入禁用提示先选项目，零 API 调用', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(screen.getByTestId('chat-input')).toBeDisabled();
    expect(screen.getByTestId('chat-input')).toHaveAttribute('placeholder', expect.stringContaining('请先在左侧选择项目'));
    expect(calls.filter((c) => c.path.startsWith('/api/chat'))).toHaveLength(0);
  });

  it('选项目后聊一聊 → 面板展开（草稿态）：不建会话、项目未锁定；开关对话框/切换项目零新增', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    // 切换项目（草稿态未绑定，Select 可用）+ 收起/再展开
    await user.selectOptions(screen.getByLabelText('项目'), '2');
    await user.click(screen.getByTestId('task-chat-open')); // 收起
    await waitFor(() => expect(screen.queryByTestId('chat-panel')).toBeNull());
    await user.click(screen.getByTestId('task-chat-open')); // 再展开
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    // 轻提示列表查询之外的写调用为零（GET /api/chat/sessions?... 仅提示数据源）
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toBe(false);
  });

  it('草稿态首条消息 → 原子建会话（first_message）+ 会话绑定 + 项目锁定 + 生成行出现', async () => {
    const user = userEvent.setup();
    const h = renderDialog();
    await openDraft(user);
    await sendFirst(user, '想要导出功能');
    // 恰一次 POST，body 携 first_message（无消息则不建——零孤儿）
    const posts = h.calls.filter((c) => c.method === 'POST' && c.path === '/api/chat/sessions');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ project_id: 1, first_message: { content: '想要导出功能' } });
    expect(screen.getByTestId('task-project')).toBeDisabled();
    expect(screen.getByTestId('task-chat-gen-row')).toBeInTheDocument();
    expect(screen.getByTestId('task-chat-summarize')).toBeEnabled();
    expect(screen.getByTestId('task-chat-open')).toHaveTextContent('收起沟通');
  });

  it('首条消息发出前切换项目 → 按切换后项目建会话', async () => {
    const user = userEvent.setup();
    const h = renderDialog();
    await openDraft(user); // 项目 1
    await user.selectOptions(screen.getByLabelText('项目'), '2'); // 未建会话 → 可切
    await user.type(screen.getByTestId('chat-input'), '换个项目聊');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('task-project')).toBeDisabled());
    const body = h.calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions')?.body as Record<string, unknown>;
    expect(body).toEqual({ project_id: 2, first_message: { content: '换个项目聊' } });
  });

  it('同项目已有 active 会话 → 空白草稿面板 + 顶部轻提示去会话中心；不出现旧对话内容', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.activeSessions = [{ id: 7, project_id: 1, status: 'active' }];
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await openDraft(user);
    // 轻提示可见且链接指向会话中心
    const hint = await screen.findByTestId('chat-existing-hint');
    expect(hint).toHaveTextContent('该项目有进行中沟通');
    expect(hint.querySelector('a')?.getAttribute('href')).toBe('#/chats');
    // 不恢复旧会话（无 GET /api/chat/sessions/7 详情）、无旧消息渲染
    expect(h.calls.some((c) => c.method === 'GET' && c.path === '/api/chat/sessions/7')).toBe(false);
    expect(screen.getByTestId('chat-messages')).not.toHaveTextContent('回复');
    // 面板仍可输入（不阻断新建）
    expect(screen.getByTestId('chat-input')).toBeEnabled();
  });

  it('无既有 active 会话 → 无轻提示', async () => {
    const user = userEvent.setup();
    renderDialog();
    await openDraft(user);
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-existing-hint')).toBeNull();
  });

  it('首条消息携带接续编号：接续入口预填 / 手动填 / 无编号三场景', async () => {
    // 接续入口（followupSource 预填编号）
    {
      const user = userEvent.setup();
      const h = harness();
      const view = render(
        <NewTaskDialog
          projects={[project({ id: 1, name: 'proj-a' })]}
          onClose={() => undefined}
          onCreated={() => undefined}
          chatPollIntervalMs={POLL_MS}
          followupSource={{ publicId: 'T-7', title: '源任务', description: '源描述', projectId: 1 }}
        />,
      );
      await user.click(view.getByTestId('task-chat-open'));
      await waitFor(() => expect(view.getByTestId('chat-panel')).toBeInTheDocument());
      await user.type(view.getByTestId('chat-input'), '接续需求');
      await user.click(view.getByTestId('chat-send'));
      await waitFor(() => expect(view.getByTestId('task-project')).toBeDisabled());
      expect(h.state.createBodies[0]).toEqual({ project_id: 1, followup_of: 'T-7', first_message: { content: '接续需求' } });
      view.unmount();
    }
    // 手动填编号
    {
      const user = userEvent.setup();
      const h = harness();
      const view = render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
      await user.selectOptions(view.getByLabelText('项目'), '1');
      await user.type(view.getByTestId('task-followup'), 'T-9');
      await user.click(view.getByTestId('task-chat-open'));
      await waitFor(() => expect(view.getByTestId('chat-panel')).toBeInTheDocument());
      await user.type(view.getByTestId('chat-input'), '手动编号');
      await user.click(view.getByTestId('chat-send'));
      await waitFor(() => expect(view.getByTestId('task-project')).toBeDisabled());
      expect(h.state.createBodies[0]).toEqual({ project_id: 1, followup_of: 'T-9', first_message: { content: '手动编号' } });
      view.unmount();
    }
    // 无编号 → body 不含 followup_of 键
    {
      const user = userEvent.setup();
      const h = renderDialog();
      await openDraft(user);
      await sendFirst(user, '普通新建');
      expect(h.state.createBodies[0]).toEqual({ project_id: 1, first_message: { content: '普通新建' } });
      expect('followup_of' in h.state.createBodies[0]).toBe(false);
    }
  });

  it('原子建会话失败（429 上限）→ 错误码转中文指引；输入回填可重试，重试成功绑定', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.sessionCreateStatus = 429;
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await openDraft(user);
    await user.type(screen.getByTestId('chat-input'), '想聊需求');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toHaveTextContent('活跃沟通会话过多'));
    // 失败回填输入（消息未落库无处可显）
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue('想聊需求'));
    expect(screen.getByTestId('task-project')).toBeEnabled();
    // 恢复服务 → 重试成功绑定
    h.state.sessionCreateStatus = 201;
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('task-project')).toBeDisabled());
    expect(h.state.createBodies).toHaveLength(2);
  });

  it('幂等重试：建会话响应失败但服务端已建 → 对账发现新增会话即绑定，不重复建', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.createSucceedsSilently = true;
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await openDraft(user);
    await user.type(screen.getByTestId('chat-input'), '网络抖动');
    await user.click(screen.getByTestId('chat-send'));
    // POST 失败（502）但重查列表出现新会话 id=9 → 绑定复用，不再 POST
    await waitFor(() => expect(screen.getByTestId('task-project')).toBeDisabled());
    expect(h.state.createBodies).toHaveLength(1);
    expect(h.calls.some((c) => c.method === 'GET' && c.path === '/api/chat/sessions/9')).toBe(true);
  });

  it('消息往返：发送 → 思考态 → Agent 回复上屏', async () => {
    const user = userEvent.setup();
    renderDialog();
    await openDraft(user);
    await sendFirst(user, '想要导出功能');
    await waitFor(() => expect(screen.getByTestId('chat-pending')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chat-messages')).toHaveTextContent('回复：想要导出功能'));
    await waitFor(() => expect(screen.queryByTestId('chat-pending')).toBeNull());
  });

  it('从对话生成：总结终态 → 标题/描述回填 + 成功提示', async () => {
    const user = userEvent.setup();
    renderDialog();
    await openDraft(user);
    await sendFirst(user, '导出报表要 CSV');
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
    await openDraft(user);
    await sendFirst(user, '想要导出功能');
    await user.type(screen.getByLabelText('标题'), '导出 CSV 报表');
    await user.type(screen.getByLabelText('描述'), '支持一键导出');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    const body = calls.find((c) => c.path === '/api/tasks')?.body as Record<string, unknown>;
    expect(body).toMatchObject({ project_id: 1, title: '导出 CSV 报表', description: '支持一键导出', chat_session_id: 1 });
  });

  it('无聊天会话提交：body 不含 chat_session_id（compact 剔除）；未开面板无生成行', async () => {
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

  it('建会话 404 source_not_found（接续编号无效）→ 错误码转中文指引', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.sessionCreateStatus = 404;
    h.state.sessionCreateError = 'source_not_found';
    render(<NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />);
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByTestId('task-followup'), 'T-999');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-input'), '无效编号');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toHaveTextContent('接续任务编号不存在'));
  });

  it('「新开沟通」按钮已移除（T-α：草稿态不再恢复/新开并存）', async () => {
    const user = userEvent.setup();
    renderDialog();
    await openDraft(user);
    await sendFirst(user, '已建会话');
    expect(screen.queryByTestId('task-chat-new')).toBeNull();
  });

  it('关闭对话框不再删除会话（卸载无 DELETE 调用）——进行中会话由会话页找回', async () => {
    const user = userEvent.setup();
    const h = harness();
    const { unmount } = render(
      <NewTaskDialog projects={[project({ id: 1 })]} onClose={() => undefined} onCreated={() => undefined} chatPollIntervalMs={POLL_MS} />,
    );
    await openDraft(user);
    await sendFirst(user, '聊过了');
    unmount();
    await new Promise((r) => setTimeout(r, 60));
    expect(h.state.deleteCalls).toBe(0);
  });
});
