/**
 * T-45 对话流验收：任务详情把「实时进度」并入对话流——
 * 两个对话角色（我=右侧 / Agent=左侧 / 系统=居中注记），实时信息如发送的消息一样
 * 出现在对话容器内、输入框上方；用户参考图（kind=screenshot 内联图）作为我方气泡进入对话。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { ReactElement } from 'react';
import { render, screen, within } from '@testing-library/react';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { TaskConversation } from '../../src/components/TaskConversation';
import { fakeApi, routeTable, type FakeHandler } from '../helpers/fakeApi';
import { artifact, message, task, taskEvent } from '../helpers/fixtures';
import type { NormalizedTaskEvent } from '../../src/ws/useTaskEvents';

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

  it('执行期工具活动条经 REST 初始加载恢复（刷新后仍在）：钉在 Agent 最新记录下', async () => {
    renderDetail(
      detailRoutes({
        events: [
          taskEvent({ id: 901, seq: 1, type: 'text', payload: JSON.stringify({ text: '我先定位代码' }), created_at: T1 }),
          taskEvent({ id: 902, seq: 2, type: 'tool_use', payload: JSON.stringify({ name: 'Read', input: { file_path: 'a.ts' } }), created_at: T2 }),
        ],
      }),
    );
    const thread = await screen.findByTestId('message-thread');
    const bar = await within(thread).findByTestId('tool-activity');
    expect(within(bar).getByTestId('tool-row-2')).toHaveTextContent('Read');
    expect(within(bar).getByTestId('tool-row-2')).toHaveTextContent('a.ts');
    // 活动条钉在 Agent 最新记录（执行组）之下 = 线程末节点
    expect(thread.lastElementChild).toBe(bar);
    // 叙述段落同走 REST 路径呈气泡形态
    expect(screen.getByTestId('event-1').classList.contains('msg-agent')).toBe(true);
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

describe('TaskConversation T-88：微信式逐段气泡 + 执行期工具活动条（组件级）', () => {
  const textEv = (seq: number, text: string): NormalizedTaskEvent => ({
    seq,
    type: 'text',
    payload: { text },
    createdAt: T1,
  });
  const toolEv = (seq: number, payload: Record<string, unknown>): NormalizedTaskEvent => ({
    seq,
    type: 'tool_use',
    payload,
    createdAt: T2,
  });

  function convElement(events: NormalizedTaskEvent[], terminal = false): ReactElement {
    return (
      <TaskConversation
        task={task({ public_id: 'T-1', status: terminal ? 'done' : 'running' })}
        messages={[]}
        events={events}
        referenceImages={[]}
        effectImages={[]}
        client={new ApiClient()}
        terminal={terminal}
        loading={false}
        error={null}
        onAnswer={async () => undefined}
        onSend={async () => true}
      />
    );
  }

  it('叙述段落逐段独立气泡：底/边框/配色同 Agent 消息气泡（.msg .msg-agent），组头仅一次', () => {
    render(convElement([textEv(1, '我先定位代码'), textEv(2, '再改样式')]));
    const ev1 = screen.getByTestId('event-1');
    const ev2 = screen.getByTestId('event-2');
    for (const ev of [ev1, ev2]) {
      expect(ev.classList.contains('msg')).toBe(true);
      expect(ev.classList.contains('msg-agent')).toBe(true);
      expect(ev.classList.contains('exec-text')).toBe(true);
    }
    // 同组（组内连续气泡间距紧凑）且组头仅出现一次
    const group = ev1.closest('.msg-group') as HTMLElement;
    expect(group).not.toBeNull();
    expect(ev2.closest('.msg-group')).toBe(group);
    expect(group.querySelectorAll('.group-head')).toHaveLength(1);
  });

  it('执行期活动条钉在 Agent 最新记录下：滚动小列表每行 = 工具名 + 目标，无目标行仅工具名', () => {
    render(
      convElement([
        textEv(1, '叙述'),
        toolEv(2, { name: 'Bash', input: { cmd: 'ls' } }),
        toolEv(3, { name: 'Grep' }),
      ]),
    );
    const thread = screen.getByTestId('message-thread');
    const bar = screen.getByTestId('tool-activity');
    // 钉在 Agent 最新记录（执行组）尾部 = 线程末节点
    expect(thread.lastElementChild).toBe(bar);
    expect(within(bar).getByText('执行中 · 工具活动')).toBeInTheDocument();
    expect(within(bar).getByTestId('tool-row-2')).toHaveTextContent('Bash');
    expect(within(bar).getByTestId('tool-row-2')).toHaveTextContent('ls');
    // 无目标（payload 无已知键）→ 仅工具名、无目标 span
    const row3 = within(bar).getByTestId('tool-row-3');
    expect(row3).toHaveTextContent('Grep');
    expect(row3.querySelector('.tool-activity-target')).toBeNull();
  });

  it('纯工具组（长时间无叙述）→ 组不渲染但活动条仍常驻（活体信号）', () => {
    render(convElement([toolEv(1, { name: 'Read', input: { file_path: 'a.ts' } })]));
    expect(screen.queryByTestId('msg-group-event-1')).toBeNull();
    const bar = screen.getByTestId('tool-activity');
    expect(screen.getByTestId('message-thread').lastElementChild).toBe(bar);
  });

  it('终态后活动条直接隐藏：无摘要、无任何展开入口', () => {
    render(convElement([textEv(1, '叙述'), toolEv(2, { name: 'Bash', input: { cmd: 'ls' } })], true));
    expect(screen.queryByTestId('tool-activity')).toBeNull();
    expect(screen.queryByTestId('tool-row-2')).toBeNull();
    expect(document.querySelector('.tool-activity')).toBeNull();
    // 叙述气泡不受影响
    expect(screen.getByTestId('event-1')).toBeInTheDocument();
  });

  it('新事件自动滚到底部：列表 scrollTop 跟随 scrollHeight', () => {
    const view = render(convElement([toolEv(1, { name: 'Read', input: { file_path: 'a.ts' } })]));
    const list = screen.getByTestId('tool-activity-list');
    Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => 200 });
    view.rerender(
      convElement([
        toolEv(1, { name: 'Read', input: { file_path: 'a.ts' } }),
        toolEv(2, { name: 'Edit', input: { file_path: 'b.ts' } }),
        toolEv(3, { name: 'Bash', input: { cmd: 'ls' } }),
        toolEv(4, { name: 'Grep', input: { pattern: 'exec' } }),
      ]),
    );
    expect(list.scrollTop).toBe(200);
  });
});