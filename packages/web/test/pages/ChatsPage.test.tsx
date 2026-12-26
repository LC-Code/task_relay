import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/**
 * 会话中心页（T-63 + T-β 三态）：列表渲染 / active 续聊与一步转任务（伴随频道）/
 * converted 只读接续 / closed 只读无转化入口 / 显式结束。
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
  /** 新建会话（POST /api/chat/sessions）记录的 project_id */
  createdProjects: number[];
  /** 首句消息（原子建会话请求体 first_message）记录的 {sessionId, content} */
  sentFirst: Array<{ sessionId: number; content: string }>;
  /** 派发被拒状态码（0/缺省 = 放行；测试中切换模拟 Agent 离线→恢复）——原子建会话：
   *  拒绝时会话不落库（零孤儿），重试整请求原样重发 */
  firstMsgReject?: number;
  /** 建会话被拒状态码 + 错误码（缺省放行） */
  createReject?: { status: number; error: string };
  nextSessionId?: number;
  /** 建任务请求体（POST /api/tasks：转任务/接续两流程记录） */
  taskBody?: Record<string, unknown> | null;
  /** 建任务返回的 public_id（缺省 T-99） */
  createdTaskId?: string;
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
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      if (state.createReject) return { status: state.createReject.status, body: { error: state.createReject.error } };
      const body = call.body as { project_id?: number; first_message?: { content?: string; image_ids?: number[] } };
      // 原子建会话（T-84）：派发被拒（no_agent_online 等）→ 会话与首条消息一并不落库（零孤儿）
      if (state.firstMsgReject) return { status: state.firstMsgReject, body: { error: 'no_agent_online' } };
      state.createdProjects.push(Number(body.project_id));
      const id = state.nextSessionId ?? 50;
      state.nextSessionId = id + 1;
      const content = String(body.first_message?.content ?? '');
      state.detail = sess({ id });
      const m = msg({ id: state.messages.length + 500, role: 'user', content, status: 'pending' });
      state.messages = [m];
      state.sentFirst.push({ sessionId: id, content });
      state.items = [item({ id, preview: null }), ...state.items];
      return { status: 201, body: { session: sess({ id }), message: m } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/(\d+)\/messages$/.test(call.path)) {
      const content = String((call.body as { content?: string }).content ?? '');
      const sessionId = Number(call.path.split('/')[4]);
      state.sentFirst.push({ sessionId, content });
      const m = msg({ id: state.messages.length + 500, role: 'user', content, status: 'pending' });
      state.messages = [...state.messages, m];
      return { status: 201, body: { message: m } };
    }
    // 接续任务（converted 会话「接续任务」入口）：源任务详情
    if (call.method === 'GET' && /^\/api\/tasks\/T-\d+$/.test(call.path)) {
      return {
        body: {
          task: task({ public_id: 'T-9', title: '报表导出', description: '支持 CSV 导出', project_id: 1 }),
          messages: [],
          artifacts: [],
          chain: [],
        },
      };
    }
    // 建任务（转任务/接续两流程共用）
    if (call.method === 'POST' && call.path === '/api/tasks') {
      state.taskBody = call.body as Record<string, unknown>;
      const publicId = state.createdTaskId ?? 'T-99';
      // 模拟 hub 绑定语义：建任务后会话携绑定任务引用（GET :id 即返回）——
      // 会话中心对话框关闭后 refreshSelected 重取详情时本地/服务端引用一致
      state.detail = { ...state.detail, task: { public_id: publicId, status: 'pending' } };
      return { status: 201, body: { task: task({ public_id: publicId, project_id: 1 }) } };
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
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-list')).toBeInTheDocument());
    expect(screen.getAllByText('proj-a').length).toBe(2); // 两个会话同项目（T-115：项目 chip 次行）
    expect(screen.getByTestId('chats-status-1')).toHaveTextContent('进行中');
    expect(screen.getByTestId('chats-status-2')).toHaveTextContent('已结束');
    // T-115：主题行与预览行同显会话内容（hub topic 缺省时回退 preview）——逐行精确断言
    expect(screen.getAllByText('想加导出功能').length).toBe(2);
    expect(screen.getByTestId('chats-item-topic-1')).toHaveTextContent('想加导出功能');
    expect(screen.getByTestId('chats-count')).toHaveTextContent('1 个进行中 · 2 个会话');
  });

  it('空态：无会话时引导去新建任务聊一聊', async () => {
    harness({ items: [], detail: sess({ id: 1 }), messages: [], deleted: [], createdProjects: [], sentFirst: [] });
    await waitFor(() => expect(screen.getByTestId('chats-count')).toHaveTextContent('0 个会话'));
    expect(screen.getByText(/暂无会话/)).toBeInTheDocument();
  });

  it('选中 active 会话（未绑定）→ 面板可继续聊 +「转为任务」与「结束会话」均可用（T-β 一步转任务）', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 1, preview: '聊聊' })],
      detail: sess({ id: 1 }),
      messages: [msg({ id: 10, role: 'user', content: '之前聊到一半' })],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-1'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(screen.getByText('之前聊到一半')).toBeInTheDocument();
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
    // active 未绑定：转任务入口与结束入口并存（不再要求先结束）
    expect(screen.getByTestId('chats-to-task')).toBeInTheDocument();
    expect(screen.getByTestId('chats-end')).toBeInTheDocument();
    expect(screen.queryByTestId('chats-accompany-task')).toBeNull();
    expect(screen.queryByTestId('chats-followup')).toBeNull();
  });

  it('「结束会话」→ DELETE 关闭：状态转已结束、面板只读且无任何转化入口', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 1, preview: '聊聊' })],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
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
    await waitFor(() => expect(screen.getByTestId('chat-input')).toBeDisabled());
    // closed 只读：无任何转化入口（推翻旧设计「closed 可转任务」）
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
    expect(screen.queryByTestId('chats-followup')).toBeNull();
    expect(screen.queryByTestId('chats-end')).toBeNull();
    // 列表徽章同步「已结束」
    await waitFor(() => expect(screen.getByTestId('chats-status-1')).toHaveTextContent('已结束'));
  });

  it('closed 会话：只读（输入禁用、占位标注只读）且无任何转化入口；历史可读', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 3, status: 'closed', preview: '历史讨论', summary: { title: '报表导出', description: '支持 CSV' } })],
      detail: sess({ id: 3, status: 'closed' }),
      messages: [msg({ id: 20, role: 'agent', content: '方案已确认' })],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-3')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-3'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(screen.getByTestId('chat-input')).toBeDisabled();
    expect(screen.getByTestId('chat-input')).toHaveAttribute('placeholder', '会话已结束（只读）');
    expect(screen.queryByTestId('chats-end')).toBeNull();
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
    expect(screen.queryByTestId('chats-followup')).toBeNull();
    expect(screen.getByText('方案已确认')).toBeInTheDocument(); // 历史只读可读
  });

  it('active 伴随中会话（绑定非终态任务）：「伴随 T-xx」链接 +「结束会话」禁用；无「转为任务」；仍可继续聊', async () => {
    window.location.hash = '';
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 5, preview: '伴随沟通中' })],
      detail: sess({ id: 5, task: { public_id: 'T-30', status: 'running' } }),
      messages: [msg({ id: 40, role: 'user', content: '执行中再补一句' })],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-5')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-5'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    // 伴随频道可继续聊（输入可用）
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
    // 「结束会话」禁用（任务存续期锁定）+ 伴随链接；无「转为任务」
    expect(screen.getByTestId('chats-accompany-task')).toHaveTextContent('伴随 T-30');
    expect(screen.getByTestId('chats-end')).toBeDisabled();
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
    // 伴随链接 → 任务页
    await user.click(screen.getByTestId('chats-accompany-task'));
    expect(window.location.hash).toBe('#/task/T-30');
  });

  it('active 会话一步「转为任务」：对话框会话注入 + 项目锁定 → 提交 → 会话保持 active 成为伴随频道', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 6, preview: '要转任务了' })],
      detail: sess({ id: 6 }),
      messages: [msg({ id: 60, role: 'agent', content: '总结好了' })],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-6')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-6'));
    await waitFor(() => expect(screen.getByTestId('chats-to-task')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-to-task'));
    await waitFor(() => expect(screen.getByTestId('new-task-dialog')).toBeInTheDocument());
    // 会话注入：对话框内沟通面板直接展开 + 「从对话生成」可用
    await waitFor(() => expect(screen.getByTestId('task-chat-summarize')).toBeInTheDocument());
    expect(screen.getAllByText('总结好了').length).toBeGreaterThanOrEqual(1); // 会话页面板 + 对话框注入面板
    expect(screen.getByLabelText('项目')).toBeDisabled();

    // 提交建任务（携带 chat_session_id）
    await user.type(screen.getByLabelText('标题'), '导出报表');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).toMatchObject({ project_id: 1, title: '导出报表', chat_session_id: 6 }));
    // 对话框关闭；会话保持 active 且绑定新任务 → 伴随链接出现、输入仍可用、无「转为任务」
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chats-accompany-task')).toHaveTextContent('伴随 T-99'));
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
  });

  it('converted 会话：徽章「已转化」+ 绑定任务链接 +「接续任务」→ 源任务上下文预填（不绑定本会话）+ 提交导航新任务页', async () => {
    window.location.hash = '';
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 4, status: 'converted', preview: '已转化的讨论' })],
      detail: sess({ id: 4, status: 'converted', task: { public_id: 'T-9', status: 'done' } }),
      messages: [msg({ id: 30, role: 'agent', content: '实现完成' })],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-4')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-4'));
    // 徽章「已转化」+ 输入解禁（T-94 直接发消息即复活）+ 绑定任务链接与接续入口
    await waitFor(() => expect(screen.getByTestId('chats-status-4')).toHaveTextContent('已转化'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
    expect(screen.getByTestId('chats-bound-task')).toHaveTextContent('T-9');
    expect(screen.queryByTestId('chats-end')).toBeNull();
    expect(screen.queryByTestId('chats-to-task')).toBeNull();

    // 接续任务：先取源任务详情再开接续对话框（源任务摘要通道）
    await user.click(screen.getByTestId('chats-followup'));
    await waitFor(() => expect(calls.some((c) => c.method === 'GET' && c.path === '/api/tasks/T-9')).toBe(true));
    await waitFor(() => expect(screen.getByTestId('followup-dialog')).toBeInTheDocument());
    const desc = screen.getByLabelText('描述') as HTMLTextAreaElement;
    expect(desc.value).toContain('【源任务】T-9');
    expect(desc.value).toContain('报表导出'); // 源任务标题烘入预填
    expect(screen.getByLabelText('项目')).toBeDisabled(); // 会话项目锁定
    expect(screen.getByTestId('task-followup')).toHaveValue('T-9');

    // 提交接续 → followup_of 源编号 + 携带本会话 id（T-80 接续继承：Hub 复活会话并绑定，
    // 沟通记录全量烘入接续任务 assign prompt）
    await user.type(screen.getByLabelText('标题'), '报表导出接续');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() =>
      expect(state.taskBody).toMatchObject({ project_id: 1, title: '报表导出接续', followup_of: 'T-9', chat_session_id: 4 }),
    );
    // 新任务页导航 + 对话框关闭
    await waitFor(() => expect(window.location.hash).toBe('#/task/T-99'));
    await waitFor(() => expect(screen.queryByTestId('followup-dialog')).toBeNull());
  });

  it('打开有已存摘要的会话 → 只读任务创建信息卡落时间线（标题+描述+复制可用，无重新生成入口；T-104）', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const summary = { title: '报表导出', description: '支持 CSV 导出' };
    const state: State = {
      items: [item({ id: 7, status: 'converted', preview: '已转化的讨论', summary })],
      detail: sess({ id: 7, status: 'converted', summary }),
      // 摘要记录行落时间线（T-104：面板自解析渲染只读卡）
      messages: [
        msg({ id: 70, role: 'agent', content: '方案已确认' }),
        msg({ id: 71, role: 'system', kind: 'summarize_request', content: '', status: 'replied' }),
        msg({ id: 72, role: 'system', kind: 'summary', content: JSON.stringify(summary), status: 'replied' }),
      ],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-7')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-7'));
    // 只读卡：标题直显 + 描述渲染 + 完成提示单条（生成中不叠加）
    await waitFor(() => expect(screen.getByTestId('chat-summary-card-72')).toBeInTheDocument());
    expect(screen.getByTestId('chat-summary-title-72')).toHaveTextContent('报表导出');
    expect(screen.getByTestId('chat-summary-desc-72')).toHaveTextContent('支持 CSV 导出');
    expect(screen.getByTestId('chat-summary-done')).toHaveTextContent('任务创建信息已生成');
    expect(screen.queryByTestId('chat-summary-running')).toBeNull();
    // 只读：重新生成入口保留在建任务对话框，会话中心不渲染
    expect(screen.queryByTestId('chat-summary-regen')).toBeNull();
    // 复制按钮可用：源文本 = 标题 + 空行 + 描述
    await user.click(screen.getByTestId('chat-summary-copy-72'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('报表导出\n\n支持 CSV 导出'));
    await waitFor(() => expect(screen.getByTestId('chat-summary-copy-72')).toHaveTextContent('已复制'));
  });

  it('打开无摘要的会话 → 面板零总结渲染（无卡片无提示气泡）', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 8, preview: '聊聊' })],
      detail: sess({ id: 8 }),
      messages: [msg({ id: 80, role: 'user', content: '随便聊聊' })],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-8')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-item-8'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(document.querySelectorAll('[data-testid^="chat-summary-card-"]').length).toBe(0);
    expect(screen.queryByTestId('chat-summary-done')).toBeNull();
    expect(screen.queryByTestId('chat-summary-running')).toBeNull();
    expect(screen.queryByTestId('chat-summary-error')).toBeNull();
  });
});

describe('ChatsPage 新建会话（主题作为第一条消息）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
  });

  it('「新建会话」→ 表单（项目预选）→ 填主题提交 → 建会话 + 主题作首句发出 + 打开新会话', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());

    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-dialog')).toBeInTheDocument());
    // 项目预选首个项目
    expect(screen.getByTestId('chats-new-project')).toHaveValue('1');

    await user.type(screen.getByTestId('chats-new-topic'), '我想给报表页加导出功能');
    await user.click(screen.getByTestId('chats-new-submit'));

    await waitFor(() => expect(state.createdProjects).toEqual([1]));
    await waitFor(() => expect(state.sentFirst).toEqual([{ sessionId: 50, content: '我想给报表页加导出功能' }]));
    // 请求体：原子建会话——project_id + first_message（纯文字不带 image_ids 键）
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions')?.body).toEqual({
      project_id: 1,
      first_message: { content: '我想给报表页加导出功能' },
    });
    // 对话框关闭 + 新会话打开（面板渲染 + URL 直达）
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(window.location.hash).toBe('#/chats/50');
    // 首句在面板消息区可见（pending 态）
    await waitFor(() => expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('我想给报表页加导出功能'));
  });

  it('校验：主题为空提交 → 错误提示，不发任何请求；Enter 提交 / Shift+Enter 换行', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));

    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('请填写会话主题'));
    expect(state.createdProjects).toHaveLength(0);

    // Enter 触发提交（换行不触发）
    await user.type(screen.getByTestId('chats-new-topic'), '主题A{Shift>}{Enter}{/Shift}补充');
    expect(state.sentFirst).toHaveLength(0);
    await user.type(screen.getByTestId('chats-new-topic'), '{Enter}');
    await waitFor(() => expect(state.sentFirst).toEqual([{ sessionId: 50, content: '主题A\n补充' }]));
  });

  it('派发被拒（409 no_agent_online）→ 中文指引 + 表单保留；原子建会话零孤儿，重试整请求原样重发', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
      firstMsgReject: 409,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await user.type(screen.getByTestId('chats-new-topic'), '聊聊导出方案');
    await user.click(screen.getByTestId('chats-new-submit'));

    // 原子建会话被拒 → 会话/消息一并未落库（零孤儿），错误指引可见、表单保留（主题不丢）
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('当前项目暂无在线 Agent'));
    expect(state.createdProjects).toHaveLength(0);
    expect(state.sentFirst).toHaveLength(0);
    expect(screen.getByTestId('chats-new-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('chats-new-topic')).toHaveValue('聊聊导出方案');

    // Agent 恢复在线 → 重试：整请求原样重发（建会话+首句一次完成），无重复遗留会话
    state.firstMsgReject = undefined;
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(state.sentFirst).toEqual([{ sessionId: 50, content: '聊聊导出方案' }]));
    expect(state.createdProjects).toEqual([1]);
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
  });

  it('建会话被拒（429 chat_session_cap）→ 错误指引；取消关闭表单不残留', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [],
      detail: sess({ id: 1 }),
      messages: [],
      deleted: [],
      createdProjects: [],
      sentFirst: [],
      createReject: { status: 429, error: 'chat_session_cap' },
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await user.type(screen.getByTestId('chats-new-topic'), '新主题');
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('活跃沟通会话过多'));
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toHaveLength(1);
    // 首句未发（会话都没建起来）
    expect(state.sentFirst).toHaveLength(0);

    await user.click(screen.getByTestId('chats-new-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
  });
});
