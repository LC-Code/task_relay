import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog, type FollowupSourceInfo } from '../../src/components/NewTaskDialog';
import { AgentChatPanel } from '../../src/components/AgentChatPanel';
import { SocketProvider } from '../../src/ws/context';
import type { UserSocketStore } from '../../src/ws/socket';
import { fakeApi } from '../helpers/fakeApi';
import { fakeOpenStore } from '../helpers/fakeWsStore';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * 接续对话框 × 聊天继承分派（T-80）：
 * 源会话 converted → 继承复活（头部绿徽章「将复用源会话」；首条消息走 POST /revive 原子复活；
 * 提交携带源会话 id）；active 空闲 → 复用（首条消息普通发送，不复活）；closed / 被占用 →
 * 降级新建（灰蓝徽章 + 悬停原因；首条消息走草稿建会话，followup_of 烘源摘要）。
 * 另含 AgentChatPanel 复活草稿态单测（converted 会话 + reviveOnFirstSend → 输入可发）。
 */

const POLL_MS = 10;

function session(over: Partial<ChatSession> = {}): ChatSession {
  return {
    id: 7,
    project_id: 1,
    status: 'converted',
    session_id: 'cli-src',
    summary: null,
    task: { public_id: 'T-9', status: 'done' },
    task_chain: [{ public_id: 'T-9', status: 'done' }],
    created_at: '2026-12-25 08:00:00',
    updated_at: '2026-12-25 09:00:00',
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
    created_at: '2026-12-25 08:30:00',
    ...over,
  };
}

function followupSource(over: Partial<FollowupSourceInfo> = {}): FollowupSourceInfo {
  return { publicId: 'T-9', title: '报表导出', description: '导出 CSV', projectId: 1, chatSessionId: 7, ...over };
}

interface HarnessState {
  /** 源会话（GET /api/chat/sessions/7 响应） */
  sess: ChatSession;
  /** 源会话历史消息 */
  messages: ChatMessage[];
  revived: boolean;
  /** POST /revive 调用次数（T-94 回归断言：复活只发生一次） */
  reviveCount: number;
  /** POST /revive 请求体 */
  reviveBody: Record<string, unknown> | null;
  /** POST /:id/messages 请求体 */
  postBody: Record<string, unknown> | null;
  /** POST /api/chat/sessions（草稿建会话）请求体 */
  createBody: Record<string, unknown> | null;
  taskBody: Record<string, unknown> | null;
  /** 建会话返回的新会话 id */
  nextSessionId: number;
}

function harness(): { calls: ReturnType<typeof fakeApi>['calls']; state: HarnessState } {
  const state: HarnessState = {
    sess: session(),
    messages: [
      msg({ id: 11, role: 'user', content: '想要导出' }),
      msg({ id: 12, role: 'agent', content: '建议 CSV' }),
      msg({ id: 13, role: 'user', content: '还要 Excel' }),
      msg({ id: 14, role: 'agent', content: '两阶段做' }),
    ],
    revived: false,
    reviveCount: 0,
    reviveBody: null,
    postBody: null,
    createBody: null,
    taskBody: null,
    nextSessionId: 50,
  };
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return { status: 200, body: { sessions: [] } }; // 列表（草稿首条发送幂等快照用）
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/(\d+)$/.test(call.path)) {
      const id = Number(call.path.split('/').pop());
      if (id === 404) return { status: 404, body: { error: 'not_found' } }; // 拉取失败注入（静默降级）
      // 复活后首条 pending 收敛为 replied（模拟 Agent 回复经轮询到达——pending 气泡阻塞续发守卫）
      const messages = state.revived
        ? state.messages.map((m) => (m.status === 'pending' ? { ...m, status: 'replied' as const } : m))
        : state.messages;
      return { status: 200, body: { session: state.sess, messages, last_id: messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/(\d+)\/revive$/.test(call.path)) {
      state.revived = true;
      state.reviveCount += 1;
      state.reviveBody = call.body as Record<string, unknown>;
      const m = msg({ id: 20, role: 'user', content: String((call.body as { content?: string }).content ?? ''), status: 'pending' });
      state.messages = [...state.messages, m];
      state.sess = { ...state.sess, status: 'active', session_id: state.sess.session_id ?? 'cli-new' };
      return { status: 201, body: { session: state.sess, message: m } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/messages$/.test(call.path)) {
      state.postBody = call.body as Record<string, unknown>;
      const m = msg({ id: 21, role: 'user', content: String((call.body as { content?: string }).content ?? ''), status: 'pending' });
      state.messages = [...state.messages, m];
      return { status: 201, body: { message: m } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      state.createBody = call.body as Record<string, unknown>;
      const s = session({ id: state.nextSessionId, status: 'active', task: null, task_chain: [], session_id: null });
      state.nextSessionId += 1;
      return { status: 201, body: { session: s, message: msg({ id: 30, role: 'user', content: 'first', status: 'pending' }) } };
    }
    if (call.method === 'POST' && call.path === '/api/tasks') {
      state.taskBody = call.body as Record<string, unknown>;
      return { status: 201, body: { task: task({ public_id: 'T-99' }) } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  return { calls, state };
}

function renderFollowup(source: FollowupSourceInfo = followupSource()): void {
  render(
    <NewTaskDialog
      projects={[project({ id: 1, name: 'proj-a' })]}
      followupSource={source}
      chatPollIntervalMs={POLL_MS}
      onClose={() => undefined}
      onCreated={() => undefined}
    />,
  );
}

async function openChatAndSend(user: ReturnType<typeof userEvent.setup>, content: string): Promise<void> {
  await user.click(screen.getByTestId('task-chat-open'));
  await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
  await waitFor(() => expect(screen.getByTestId('chat-header-badge')).toBeInTheDocument());
  await user.type(screen.getByTestId('chat-input'), content);
  await user.click(screen.getByTestId('chat-send'));
}


describe('NewTaskDialog × 接续聊天继承（T-80）', () => {
  it('源会话 converted → 继承复活：绿徽章含历史条数；首条消息走 /revive；面板转可发；提交携带源会话 id', async () => {
    const user = userEvent.setup();
    const { calls, state } = harness();
    renderFollowup();
    await openChatAndSend(user, '接续：加导出');
    // 徽章：将复用源会话 + 历史 4 条随任务继承
    expect(screen.getByTestId('chat-header-badge')).toHaveTextContent('将复用 T-9 的沟通会话（历史 4 条随任务继承）');
    // converted 历史照常展示 + 输入可发（复活草稿态）
    await waitFor(() => expect(screen.getByText('想要导出')).toBeInTheDocument());
    // 首条消息走复活端点（原子复活+落首条）
    await waitFor(() => expect(state.revived).toBe(true));
    expect(state.reviveBody).toMatchObject({ content: '接续：加导出' });
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toBe(false); // 不新建会话
    // 复活成功 → 会话 active，不再出只读提示（轮询回写同 id）
    await waitFor(() => expect(screen.getByTestId('chat-input')).not.toBeDisabled());
    // 提交 → 携源会话 id + followup_of（Hub 放行 converted 并复活绑定）
    await user.type(screen.getByTestId('task-title'), '接续任务标题');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).toMatchObject({ followup_of: 'T-9', chat_session_id: 7 }));
  });

  it('T-133：复活成功 → 首条消息气泡即显（WS open 轮询关闭、面板本地追加不等 Agent 应答）；同 id chat.event 帧到达 → 幂等去重不重泡', async () => {
    const user = userEvent.setup();
    const { state } = harness();
    const store = fakeOpenStore(); // 恒 open：面板零轮询（T-121 治理），气泡只能靠本地追加/实时帧
    render(
      <SocketProvider store={store as unknown as UserSocketStore}>
        <NewTaskDialog
          projects={[project({ id: 1, name: 'proj-a' })]}
          followupSource={followupSource()}
          chatPollIntervalMs={POLL_MS}
          onClose={() => undefined}
          onCreated={() => undefined}
        />
      </SocketProvider>,
    );
    await openChatAndSend(user, '接续：加导出');
    await waitFor(() => expect(state.revived).toBe(true));
    // 气泡即显：复活落库首条（id 20）入消息流——轮询关闭下仅靠本地追加，不等 Agent 首帧应答
    await waitFor(() => expect(screen.getByText('接续：加导出')).toBeInTheDocument());
    expect(screen.getAllByText('接续：加导出')).toHaveLength(1);
    // hub 推帧（同 id）到达 → 帧合并=已存在替换（T-133 双保险同 id 幂等），不重复气泡
    store.emit({ type: 'chat.event', session_id: 7, message: msg({ id: 20, role: 'user', content: '接续：加导出', status: 'replied' }) });
    await waitFor(() => expect(screen.getByText('接续：加导出')).toBeInTheDocument());
    expect(screen.getAllByText('接续：加导出')).toHaveLength(1);
    // 异 id 帧（Agent 回复）照常追加：帧合并通道不被本地追加破坏。先落库再推帧（hub 真实序：
    // 持久化先于推送）——否则帧后 REST 校准以无该行的服务端态覆盖本地追加（假服务端缺失语义）
    state.messages = [...state.messages, msg({ id: 25, role: 'agent', content: 'Agent 回复', status: 'replied' })];
    store.emit({ type: 'chat.event', session_id: 7, message: msg({ id: 25, role: 'agent', content: 'Agent 回复', status: 'replied' }) });
    await waitFor(() => expect(screen.getByText('Agent 回复')).toBeInTheDocument());
    expect(screen.getAllByText('接续：加导出')).toHaveLength(1);
    expect(screen.getAllByText('Agent 回复')).toHaveLength(1);
  });

  it('复活成功后续发第二条消息 → 走普通消息端点（不再误入复活端点，T-94 回归）', async () => {
    const user = userEvent.setup();
    const { state } = harness();
    renderFollowup();
    await openChatAndSend(user, '接续：加导出');
    await waitFor(() => expect(state.reviveCount).toBe(1));
    // 复活成功 → 会话 active 自动退出复活态：第二条消息走普通消息端点
    await user.type(screen.getByTestId('chat-input'), '对就是这样');
    await waitFor(() => expect(screen.getByTestId('chat-send')).toBeEnabled()); // 首条 sending/pending 收尾
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(state.postBody).toMatchObject({ content: '对就是这样' }));
    // 复活端点只被调一次（续发不再 409 session_not_active）
    expect(state.reviveCount).toBe(1);
  });

  it('源会话 active 空闲 → 复用（不复活）：徽章同绿；首条消息普通发送；提交携带会话 id', async () => {
    const user = userEvent.setup();
    const { calls, state } = harness();
    state.sess = session({ status: 'active', task: null, task_chain: [] });
    renderFollowup();
    await openChatAndSend(user, '继续聊');
    expect(screen.getByTestId('chat-header-badge')).toHaveTextContent('将复用 T-9 的沟通会话');
    await waitFor(() => expect(state.postBody).toMatchObject({ content: '继续聊' }));
    expect(state.revived).toBe(false);
    expect(calls.some((c) => c.method === 'POST' && /\/revive$/.test(c.path))).toBe(false);
    await user.type(screen.getByTestId('task-title'), '标题');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).toMatchObject({ followup_of: 'T-9', chat_session_id: 7 }));
  });

  it('源会话 closed → 降级新建：灰蓝徽章「新建会话（源任务摘要已烘入）」+ 悬停原因；首条消息走草稿建会话', async () => {
    const user = userEvent.setup();
    const { calls, state } = harness();
    state.sess = session({ status: 'closed' });
    renderFollowup();
    await openChatAndSend(user, '重新讨论');
    const badge = screen.getByTestId('chat-header-badge');
    expect(badge).toHaveTextContent('新建会话（源任务摘要已烘入）');
    expect(badge).toHaveAttribute('title', expect.stringContaining('源会话已结束'));
    // 草稿建会话：followup_of 随首条下发（源任务摘要通道）
    await waitFor(() => expect(state.createBody).toMatchObject({ project_id: 1, followup_of: 'T-9' }));
    expect(state.revived).toBe(false);
    expect(calls.some((c) => c.method === 'POST' && /\/revive$/.test(c.path))).toBe(false);
    await user.type(screen.getByTestId('task-title'), '标题');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).toMatchObject({ chat_session_id: 50, followup_of: 'T-9' }));
  });

  it('源会话 active 被占用（绑定非终态任务）→ 降级新建：徽章悬停提示伴随占用', async () => {
    const user = userEvent.setup();
    const { state } = harness();
    state.sess = session({ status: 'active', task: { public_id: 'T-5', status: 'running' }, task_chain: [{ public_id: 'T-5', status: 'running' }] });
    renderFollowup();
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-header-badge')).toBeInTheDocument());
    const badge = screen.getByTestId('chat-header-badge');
    expect(badge).toHaveTextContent('新建会话（源任务摘要已烘入）');
    expect(badge).toHaveAttribute('title', expect.stringContaining('正伴随其他任务执行'));
  });

  it('源会话拉取失败 → 降级新建（灰蓝徽章提示获取失败；草稿路径可用）', async () => {
    const user = userEvent.setup();
    const { state } = harness();
    renderFollowup(followupSource({ chatSessionId: 404 }));
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    const badge = screen.getByTestId('chat-header-badge');
    expect(badge).toHaveTextContent('新建会话（源任务摘要已烘入）');
    expect(badge).toHaveAttribute('title', expect.stringContaining('源会话状态获取失败'));
    await waitFor(() => expect(screen.getByTestId('chat-input')).not.toBeDisabled());
    await user.type(screen.getByTestId('chat-input'), '重开讨论');
    await user.click(screen.getByTestId('chat-send'));
    await user.type(screen.getByTestId('task-title'), '标题');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).toMatchObject({ chat_session_id: 50 }));
  });
});

describe('AgentChatPanel × 复活草稿态（T-80）', () => {
  it('converted 会话 + reviveOnFirstSend → 输入可发，首条消息经 onFirstSend（复活回调）；不带旗标 → 只读', async () => {
    const user = userEvent.setup();
    const sent: string[] = [];
    const conv = session({ status: 'converted' });
    const { rerender } = render(
      <AgentChatPanel session={conv} pollIntervalMs={POLL_MS} onFirstSend={(c) => {
        sent.push(c);
        return Promise.resolve(undefined);
      }} />,
    );
    expect(screen.getByTestId('chat-input')).toBeDisabled(); // 无旗标：converted 只读
    rerender(
      <AgentChatPanel session={conv} pollIntervalMs={POLL_MS} reviveOnFirstSend onFirstSend={(c) => {
        sent.push(c);
        return Promise.resolve(undefined);
      }} />,
    );
    await waitFor(() => expect(screen.getByTestId('chat-input')).not.toBeDisabled());
    await user.type(screen.getByTestId('chat-input'), '复活首条');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(sent).toEqual(['复活首条']));
  });

  it('复活成功（父层回写 active 会话）→ 自动退出复活态：续发走普通端点、不再经 onFirstSend（T-94）', async () => {
    const user = userEvent.setup();
    const conv = session({ status: 'converted' });
    const active: ChatSession = { ...conv, status: 'active' };
    const posts: string[] = [];
    // 会话状态可变：轮询初值 converted（复活态成立）；复活回调内切 active（父层回写同源）
    const state: { sess: ChatSession } = { sess: conv };
    fakeApi((call) => {
      if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions/7') {
        return { status: 200, body: { session: state.sess, messages: [], last_id: null } };
      }
      if (call.method === 'POST' && call.path === '/api/chat/sessions/7/messages') {
        const content = String((call.body as { content?: string }).content ?? '');
        posts.push(content);
        return { status: 201, body: { message: msg({ id: 21, content }) } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    const onFirstSend = vi.fn().mockImplementation(async () => {
      state.sess = active;
    });
    const { rerender } = render(<AgentChatPanel session={conv} pollIntervalMs={POLL_MS} reviveOnFirstSend onFirstSend={onFirstSend} />);
    await user.type(screen.getByTestId('chat-input'), '复活首条');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(onFirstSend).toHaveBeenCalledWith('复活首条', undefined));
    // 父层复活成功后以同 id active 会话回写 → 面板自动退出复活态
    rerender(<AgentChatPanel session={active} pollIntervalMs={POLL_MS} reviveOnFirstSend onFirstSend={onFirstSend} />);
    await user.type(screen.getByTestId('chat-input'), '第二条');
    await waitFor(() => expect(screen.getByTestId('chat-send')).toBeEnabled()); // 首条 sending 收尾
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(posts).toEqual(['第二条']));
    expect(onFirstSend).toHaveBeenCalledTimes(1); // 复活回调不再被调
  });
});
