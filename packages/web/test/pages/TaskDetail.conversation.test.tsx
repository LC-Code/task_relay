/**
 * T-45 对话流验收：任务详情把「实时进度」并入对话流——
 * 两个对话角色（我=右侧 / Agent=左侧 / 系统=居中注记），实时信息如发送的消息一样
 * 出现在对话容器内、输入框上方；用户参考图（kind=screenshot 内联图）作为我方气泡进入对话。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeHandler } from '../helpers/fakeApi';
import { artifact, message, task, taskEvent } from '../helpers/fixtures';

const T0 = '2026-12-18T08:00:00.000Z';
const T1 = '2026-12-18T08:01:00.000Z';
const T2 = '2026-12-18T08:02:00.000Z';
const T3 = '2026-12-18T08:03:00.000Z';

function detailRoutes(over: {
  messages?: ReturnType<typeof message>[];
  artifacts?: ReturnType<typeof artifact>[];
  events?: ReturnType<typeof taskEvent>[];
}): FakeHandler {
  return routeTable({
    'GET /api/tasks/T-1': {
      body: {
        task: task({ public_id: 'T-1', status: 'running' }),
        messages: over.messages ?? [],
        artifacts: over.artifacts ?? [],
      },
    },
    'GET /api/tasks/T-1/events': { body: { events: over.events ?? [] } },
    'GET /api/artifacts/300': { raw: new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 }) },
  });
}

function renderDetail(routes: FakeHandler) {
  fakeApi(routes);
  return render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
}

describe('TaskDetailPage 对话流（实时进度并入对话）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('实时进度事件以 Agent 执行组进入对话容器（叙述段落、工具气泡隐藏），位于输入框上方', async () => {
    renderDetail(
      detailRoutes({
        messages: [message({ id: 500, author_type: 'user', kind: 'comment', content: '补充指令', created_at: T0 })],
        events: [
          taskEvent({ id: 901, seq: 1, type: 'text', payload: JSON.stringify({ text: '我先定位代码' }), created_at: T1 }),
          taskEvent({ id: 902, seq: 2, type: 'tool_use', payload: JSON.stringify({ name: 'Bash', input: { cmd: 'ls' } }), created_at: T2 }),
          taskEvent({ id: 903, seq: 3, type: 'tool_use', payload: JSON.stringify({ name: 'Edit', input: { file_path: 'x.ts' } }), created_at: T3 }),
        ],
      }),
    );
    const thread = await screen.findByTestId('message-thread');
    const userMsg = within(thread).getByTestId('msg-500');
    const textEv = within(thread).getByTestId('event-1');
    // 执行组：叙述以 Agent 正文段落进入对话流（组内无独立头部），data-author=agent
    expect(textEv).toHaveAttribute('data-author', 'agent');
    expect(textEv.classList.contains('exec-text')).toBe(true);
    expect(within(textEv.closest('.msg-group') as HTMLElement).queryAllByTestId('group-summary')).toHaveLength(0);
    // T-79 降噪：工具气泡与逐条明细不出现在对话流
    expect(within(thread).queryByTestId('event-2')).toBeNull();
    expect(within(thread).queryByTestId('event-3')).toBeNull();
    expect(within(thread).queryAllByTestId('group-summary')).toHaveLength(0);
    // 时间序：消息 → 文本进度（执行组）
    expect(userMsg.compareDocumentPosition(textEv) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 对话流整体在输入框上方（输入框是容器最后一个交互块）
    const input = screen.getByTestId('message-input');
    expect(thread.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('用户参考图（screenshot 内联图）作为我方气泡进入对话首位，附件画廊不再重复展示', async () => {
    renderDetail(
      detailRoutes({
        messages: [message({ id: 500, author_type: 'user', kind: 'comment', content: '补充指令', created_at: T0 })],
        artifacts: [
          artifact({ id: 300, kind: 'screenshot', mime_type: 'image/png', filename: 'ref.png', created_at: '2026-12-18T07:00:00.000Z' }),
          artifact({ id: 301, kind: 'other', mime_type: 'application/pdf', filename: '报告.pdf' }),
        ],
      }),
    );
    const thread = await screen.findByTestId('message-thread');
    const img = await within(thread).findByTestId('artifact-img-300');
    expect(img.getAttribute('src')).toMatch(/^blob:/);
    // 我方角色气泡（对话右角色），且早于 08:00 的用户消息
    expect(img.closest('.msg-user')).not.toBeNull();
    const userMsg = within(thread).getByTestId('msg-500');
    expect(img.closest('.msg')!.compareDocumentPosition(userMsg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 画廊只留非截图产物
    const gallery = screen.getByTestId('artifacts-gallery');
    expect(within(gallery).queryByTestId('artifact-img-300')).toBeNull();
    expect(within(gallery).getByTestId('artifact-download-301')).toBeInTheDocument();
  });

  it('状态注记事件以居中系统气泡进入对话流', async () => {
    renderDetail(
      detailRoutes({
        events: [taskEvent({ id: 905, seq: 5, type: 'status', payload: JSON.stringify({ text: '状态变更' }), created_at: T1 })],
      }),
    );
    const thread = await screen.findByTestId('message-thread');
    const note = within(thread).getByTestId('event-5');
    expect(note).toHaveAttribute('data-author', 'system');
    expect(note.closest('.msg-system')).not.toBeNull();
    expect(note).toHaveTextContent('状态变更');
  });

  it('顶部统计行删除（T-79 降噪）：对话区不再有 文本 N · 工具调用 N', async () => {
    renderDetail(
      detailRoutes({
        events: [
          taskEvent({ id: 901, seq: 1, type: 'text', payload: JSON.stringify({ text: '叙述' }), created_at: T1 }),
          taskEvent({ id: 902, seq: 2, type: 'tool_use', payload: JSON.stringify({ name: 'Bash', input: { cmd: 'ls' } }), created_at: T2 }),
        ],
      }),
    );
    await screen.findByTestId('message-thread');
    expect(screen.queryByTestId('progress-stats')).toBeNull();
    expect(document.querySelector('.progress-stats')).toBeNull();
  });

  it('空对话（无消息/无事件/无参考图）→ 占位提示 + 输入框仍在', async () => {
    renderDetail(detailRoutes({}));
    const thread = await screen.findByTestId('message-thread');
    expect(within(thread).getByText('暂无消息')).toBeInTheDocument();
    expect(screen.getByTestId('message-input')).toBeInTheDocument();
  });

  it('事件加载失败 → 对话区错误行提示', async () => {
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/tasks/T-1') {
        return { body: { task: task({ public_id: 'T-1', status: 'running' }), messages: [], artifacts: [] } };
      }
      if (call.method === 'GET' && call.path === '/api/tasks/T-1/events') return { status: 500, body: { error: 'boom' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    expect(await screen.findByText(/进度加载失败/)).toBeInTheDocument();
  });
});