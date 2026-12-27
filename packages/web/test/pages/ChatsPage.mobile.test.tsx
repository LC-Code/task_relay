import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { stubMatchMedia } from '../helpers/mobile';
import { formatDateTime } from '../../src/format';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/** 移动端会话页（设计稿④⑤）：列表页与全屏对话页互斥切换，‹ 返回列表；
 * 路由注入（#/chats/:id → sessionId prop）直达详情；「转为任务」移动端闭环。 */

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

interface HarnessOpts {
  detail?: ChatSession;
  /** 路由注入（#/chats/:id → sessionId prop） */
  sessionId?: number | null;
}

interface HarnessState {
  summarizeCalls: number;
  taskBody: Record<string, unknown> | null;
  /** 新建会话（POST /api/chat/sessions）记录 */
  createdProjects: number[];
  /** 首句消息（POST /:id/messages）记录 */
  sentFirst: Array<{ sessionId: number; content: string }>;
}

function harness(opts: HarnessOpts = {}): { calls: FakeCall[]; state: HarnessState } {
  let detail = opts.detail ?? sess({ id: 11 });
  const state: HarnessState = { summarizeCalls: 0, taskBody: null, createdProjects: [], sentFirst: [] };
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return {
        body: {
          sessions: [
            item({ id: 11 }),
            item({ id: 12, status: 'closed', preview: 'preview-b' }),
            item({ id: 13, status: 'converted', preview: 'preview-c' }),
          ],
        },
      };
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: detail, messages: [msg({ id: 1 })], last_id: 1 } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/summarize$/.test(call.path)) {
      state.summarizeCalls += 1;
      return { status: 201, body: { message_id: 90 } };
    }
    if (call.method === 'POST' && call.path === '/api/tasks') {
      state.taskBody = call.body as Record<string, unknown>;
      // 模拟 hub 绑定语义：建任务后会话携绑定任务引用（GET :id 即返回，T-92 refreshSelected 同源）
      detail = { ...detail, task: { public_id: 'T-99', status: 'pending' } };
      return { status: 201, body: { task: task({ public_id: 'T-99' }) } };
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
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      // 原子建会话（T-84）：first_message 随建会话一次下发
      const body = call.body as { project_id?: number; first_message?: { content?: string } };
      const sessionId = 50;
      state.createdProjects.push(Number(body.project_id));
      state.sentFirst.push({ sessionId, content: String(body.first_message?.content ?? '') });
      return { status: 201, body: { session: sess({ id: sessionId }), message: msg({ id: 60, role: 'user', status: 'pending' }) } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/messages$/.test(call.path)) {
      state.sentFirst.push({ sessionId: Number(call.path.split('/')[4]), content: String((call.body as { content?: string }).content ?? '') });
      return { status: 201, body: { message: msg({ id: 60, role: 'user', content: 'topic', status: 'pending' }) } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    return { status: 404, body: { error: 'not_found' } };
  });
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  render(
    <AuthProvider client={new ApiClient()}>
      <ChatsPage sessionId={opts.sessionId ?? null} />
    </AuthProvider>,
  );
  return { calls, state };
}

describe('ChatsPage 移动端（列表 ↔ 全屏对话）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(true);
  });

  it('列表页单列渲染会话卡；无右列详情面板', async () => {
    harness();
    const list = await screen.findByTestId('chats-list');
    expect(list).toHaveClass('m-full');
    expect(screen.getByTestId('chats-item-11')).toBeInTheDocument();
    expect(screen.getByTestId('chats-status-12')).toHaveTextContent('已结束');
    expect(screen.queryByTestId('chats-detail')).toBeNull();
  });

  it('T-135 移动端同构三行：主题行（preview）+ 次行项目名 + meta 右端消息数/相对时间', async () => {
    harness();
    const list = await screen.findByTestId('chats-list');
    const card = within(list).getByTestId('chats-item-11');
    // 首行 = 会话内容（preview）；项目名在次行名称段（T-135「项目 · Agent」不再占主题行）
    expect(within(card).getByTestId('chats-item-topic-11')).toHaveTextContent('preview-a');
    expect(within(card).getByTestId('chats-item-topic-11').textContent).not.toContain('proj-a');
    expect(within(card).getByTestId('chats-item-names-11')).toHaveTextContent('proj-a');
    // meta：消息数 + 相对时间（非精确到秒的本地化时间）
    expect(card.textContent).toContain('3 条消息');
    expect(card.textContent).not.toContain(formatDateTime('2026-12-24 09:00:00'));
    expect(card.textContent).toMatch(/(\d+ 分钟前|\d+ 小时前|\d+ 天前|刚刚)/);
  });

  it('T-69 冗余收敛：无消息会话「（暂无消息）」与「0 条消息」只出现一处', async () => {
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(true);
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/auth/me') {
        return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
      }
      if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
        return { body: { sessions: [item({ id: 21, preview: null, summary: null, message_count: 0 })] } };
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
    const list = await screen.findByTestId('chats-list');
    const card = within(list).getByTestId('chats-item-21');
    expect(card.textContent).toContain('（暂无消息）');
    expect(card.textContent).not.toContain('0 条消息');
    // meta 只剩相对时间
    expect(within(card).getByText(/(\d+ 分钟前|\d+ 小时前|\d+ 天前|刚刚)/, { exact: false })).toBeInTheDocument();
  });

  it('T-69 移动端不渲染页头说明（page-desc）', async () => {
    harness();
    await screen.findByTestId('chats-list');
    expect(document.querySelector('.chats-page .page-desc')).toBeNull();
  });

  it('点会话 → 全屏对话（返回头 + 面板）+ URL 同步 #/chats/:id；‹ 返回列表并复位 #/chats', async () => {
    harness();
    await screen.findByTestId('chats-list');
    await userEvent.setup().click(screen.getByTestId('chats-item-11'));

    const detail = await screen.findByTestId('chats-mobile-detail');
    expect(detail).toBeInTheDocument();
    expect(screen.queryByTestId('chats-list')).toBeNull();
    expect(screen.getByTestId('chats-mobile-back')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/chats/11');

    await screen.findByText('hello', { selector: '.chat-msg *, .chat-msg' });
    await userEvent.setup().click(screen.getByTestId('chats-mobile-back'));
    await waitFor(() => expect(screen.getByTestId('chats-list')).toBeInTheDocument());
    expect(screen.queryByTestId('chats-mobile-detail')).toBeNull();
    expect(window.location.hash).toBe('#/chats');
  });

  it('路由注入（sessionId prop）→ 直达全屏对话（#/chats/:id 深链形态）', async () => {
    harness({ sessionId: 11 });
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.queryByTestId('chats-list')).toBeNull();
    await screen.findByText('hello', { selector: '.chat-msg *, .chat-msg' });
  });

  it('closed 会话全屏头只读：无任何转化入口（无「转为任务」无「接续任务」无「结束」）', async () => {
    harness({ detail: sess({ id: 12, status: 'closed' }) });
    await screen.findByTestId('chats-list');
    await userEvent.setup().click(screen.getByTestId('chats-item-12'));
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.getByTestId('chat-input')).toBeDisabled();
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
    expect(screen.queryByTestId('chats-followup')).toBeNull();
    expect(screen.queryByTestId('chats-end')).toBeNull();
  });

  it('active 伴随中会话全屏头：仅「伴随 T-xx」链接（结束被任务存续期锁定）；仍可继续聊', async () => {
    const user = userEvent.setup();
    harness({ detail: sess({ id: 11, task: { public_id: 'T-30', status: 'running' } }) });
    await screen.findByTestId('chats-list');
    await user.click(screen.getByTestId('chats-item-11'));
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.getByTestId('chats-accompany-task')).toHaveTextContent('伴随 T-30');
    expect(screen.queryByTestId('chats-end')).toBeNull();
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
    // 伴随频道可继续聊（输入可用）
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
  });

  it('converted 会话全屏头：「接续任务」→ 取源任务详情开接续对话框（源上下文预填、不绑定本会话）', async () => {
    window.location.hash = '';
    const user = userEvent.setup();
    const { state } = harness({ detail: sess({ id: 13, status: 'converted', task: { public_id: 'T-9', status: 'done' } }) });
    await screen.findByTestId('chats-list');
    await user.click(screen.getByTestId('chats-item-13'));
    await screen.findByTestId('chats-mobile-detail');
    // converted 输入解禁（T-94 直接发消息即复活续聊）
    await waitFor(() => expect(screen.getByTestId('chat-input')).not.toBeDisabled());
    expect(screen.queryByTestId('chats-to-task')).toBeNull();
    expect(screen.queryByTestId('chats-end')).toBeNull();

    await user.click(screen.getByTestId('chats-followup'));
    await screen.findByTestId('followup-dialog');
    // 源任务上下文预填 + 项目锁定；接续引用锁定源编号
    const desc = screen.getByLabelText('描述') as HTMLTextAreaElement;
    expect(desc.value).toContain('【源任务】T-9');
    expect(screen.getByLabelText('项目')).toBeDisabled();
    expect(screen.getByTestId('task-followup')).toHaveValue('T-9');

    await user.type(screen.getByLabelText('标题'), '接续新任务');
    await user.click(screen.getByTestId('task-create-submit'));
    // T-80 接续继承：携带本会话 id——Hub 复活会话并绑定（沟通记录全量烘入接续任务）
    await waitFor(() =>
      expect(state.taskBody).toMatchObject({ project_id: 1, title: '接续新任务', followup_of: 'T-9', chat_session_id: 13 }),
    );
    await waitFor(() => expect(window.location.hash).toBe('#/task/T-99'));
  });

  it('页头「新建会话」→ 项目 + 主题表单 → 创建并以主题作首句 → 直接进全屏对话（URL 直达）', async () => {
    const user = userEvent.setup();
    const { state } = harness();
    await screen.findByTestId('chats-list');

    await user.click(screen.getByTestId('chats-new'));
    await screen.findByTestId('chats-new-dialog');
    // 项目预选首个项目；主题 Enter 提交
    expect(screen.getByTestId('chats-new-project')).toHaveValue('1');
    await user.type(screen.getByTestId('chats-new-topic'), '移动端开聊主题{Enter}');

    await waitFor(() => expect(state.createdProjects).toEqual([1]));
    await waitFor(() => expect(state.sentFirst).toEqual([{ sessionId: 50, content: '移动端开聊主题' }]));
    // 创建成功 → 全屏对话打开（列表隐藏）+ URL 同步
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.queryByTestId('chats-list')).toBeNull();
    expect(window.location.hash).toBe('#/chats/50');
  });

  it('转为任务（active 一步直达）：挂载自动总结 + 项目锁定 + 提交携带 chat_session_id + 会话保持 active 伴随频道', async () => {
    const user = userEvent.setup();
    const { state } = harness({ detail: sess({ id: 12 }) });
    await screen.findByTestId('chats-list');
    await user.click(screen.getByTestId('chats-item-12'));
    await screen.findByTestId('chats-mobile-detail');
    await user.click(screen.getByTestId('chats-to-task'));

    await screen.findByTestId('new-task-dialog');
    expect(screen.getByLabelText('项目')).toBeDisabled(); // 会话项目锁定
    expect(screen.getByTestId('task-chat-mobile-status')).toBeInTheDocument(); // 移动端状态行（无生成按钮行）
    expect(screen.queryByTestId('task-chat-gen-row')).toBeNull();
    await waitFor(() => expect(state.summarizeCalls).toBe(1)); // 挂载自动发起总结

    await user.type(screen.getByLabelText('标题'), '手动补充标题');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).not.toBeNull());
    expect(state.taskBody).toMatchObject({ project_id: 1, title: '手动补充标题', chat_session_id: 12 });
    // 建任务成功 → 对话框关闭；会话保持 active 成为新任务伴随频道（输入可用 + 全屏头仅伴随链接）
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chats-accompany-task')).toHaveTextContent('伴随 T-99'));
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
  });

  it('转为任务对话框取消 → onClose 关闭（不建任务；会话保持 active 可继续聊）', async () => {
    const user = userEvent.setup();
    const { state } = harness({ detail: sess({ id: 12 }) });
    await screen.findByTestId('chats-list');
    await user.click(screen.getByTestId('chats-item-12'));
    await screen.findByTestId('chats-mobile-detail');
    await user.click(screen.getByTestId('chats-to-task'));
    await screen.findByTestId('new-task-dialog');
    await user.click(screen.getByTestId('new-task-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    expect(state.taskBody).toBeNull();
    // 会话保持 active（无任务提交 → 无变更；输入可用）
    expect(screen.getByTestId('chats-mobile-detail')).toBeInTheDocument();
    expect(screen.getByTestId('chat-input')).not.toBeDisabled();
  });

  it('移动端顶栏项目筛选 select → onSelectProject 回调（全部/指定项目）', async () => {
    const user = userEvent.setup();
    const onSelectProject = vi.fn();
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(true);
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/auth/me') {
        return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
      }
      if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
        return { body: { sessions: [item({ id: 11 })] } };
      }
      if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
        return { body: { session: sess({ id: 11 }), messages: [msg({ id: 1 })], last_id: 1 } };
      }
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    localStorage.setItem(TOKEN_KEY, 'tok-test');
    render(
      <AuthProvider client={new ApiClient()}>
        <ChatsPage selectedProjectId={1} onSelectProject={onSelectProject} />
      </AuthProvider>,
    );
    const select = await screen.findByTestId('chats-project-select');
    expect(select).toHaveValue('1');
    await user.selectOptions(select, '');
    expect(onSelectProject).toHaveBeenLastCalledWith(null);
    await user.selectOptions(select, '1');
    expect(onSelectProject).toHaveBeenLastCalledWith(1);
  });

  it('全屏对话打开期间背景滚动容器锁定，返回后恢复（滚动链穿透修复）', async () => {
    const main = document.createElement('div');
    main.className = 'mobile-main';
    document.body.appendChild(main);
    try {
      harness();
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

  it('T-127 移动端：active + 绑定任务已终态（复活分支）链条恒可见，状态按钮照旧', async () => {
    harness({
      sessionId: 11,
      detail: sess({
        id: 11,
        status: 'active',
        task: { public_id: 'T-8', status: 'done' },
        task_chain: [
          { public_id: 'T-7', status: 'done' },
          { public_id: 'T-8', status: 'done' },
        ],
      }),
    });
    await screen.findByTestId('chats-mobile-detail');
    // 此前移动端头部同桌面：仅 converted / active-伴随分支渲染链条，复活后整条消失
    expect(screen.getByTestId('chat-chain')).toBeInTheDocument();
    expect(screen.getByTestId('chat-chain-chip-T-8')).toHaveClass('current');
    expect(screen.getByTestId('chats-to-task')).toBeInTheDocument();
    expect(screen.getByTestId('chats-end')).toBeInTheDocument();
  });
});
