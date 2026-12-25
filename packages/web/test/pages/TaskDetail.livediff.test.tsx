/**
 * T-79 乙 执行中实时 diff（web 接线）：WS task.live_diff 帧实时更新右栏 Changes 卡（PR 式）/
 * REST 任务行 live_diff 列兜底（初始加载与断线重连 load() 校准同源）/
 * 终态以 diff_snapshot 为权威（T-93：无快照不渲染最终变更卡，live_diff 终态清列语义）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';
import { fakeApi, routeTable } from '../helpers/fakeApi';
import { task, taskEvent } from '../helpers/fixtures';

const LIVE_DIFF = [
  'diff --git a/src/panel.tsx b/src/panel.tsx',
  '--- a/src/panel.tsx',
  '+++ b/src/panel.tsx',
  '@@ -1 +1,2 @@',
  '+new line',
].join('\n');

function makeTestStore(): UserSocketStore {
  return new UserSocketStore({
    fetchTicket: async () => 'tk',
    socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 5,
  });
}

function detailRoutes(over: { task?: Partial<ReturnType<typeof task>>; events?: ReturnType<typeof taskEvent>[] } = {}) {
  return routeTable({
    'GET /api/tasks/T-1': {
      body: {
        task: task({ public_id: 'T-1', status: 'running', ...over.task }),
        messages: [],
        artifacts: [],
      },
    },
    'GET /api/tasks/T-1/events': { body: { events: over.events ?? [] } },
  });
}

function renderDetail(routes: ReturnType<typeof detailRoutes>) {
  const store = makeTestStore();
  fakeApi(routes);
  render(
    <SocketProvider store={store}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
  return store;
}

describe('TaskDetailPage 实时 diff（T-79 乙）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('REST 任务行 live_diff（断线重连 load() 兜底同源）→ Changes 卡 PR 式逐文件 diff', async () => {
    renderDetail(detailRoutes({ task: { live_diff: LIVE_DIFF, live_diff_truncated: 0, live_diff_at: '2026-12-25 08:00:00' } }));
    const panel = await screen.findByTestId('changes-panel');
    const file = within(panel).getByTestId('changes-file-0');
    expect(file).toHaveTextContent('src/panel.tsx');
    expect(within(file).getByText('+1')).toBeInTheDocument();
    expect(within(file).getByText('-0')).toBeInTheDocument();
  });

  it('WS task.live_diff 帧 → Changes 卡实时更新（甲时间线升级为 PR 式）', async () => {
    const store = renderDetail(
      detailRoutes({
        events: [taskEvent({ id: 901, seq: 1, type: 'tool_use', payload: JSON.stringify({ name: 'Edit', input: { file_path: 'src/panel.tsx' } }) })],
      }),
    );
    // 甲阶段形态：事件时间线（次改动计数）
    const panel = await screen.findByTestId('changes-panel');
    expect(within(panel).getByTestId('changes-file-0')).toHaveTextContent('1 次改动');

    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.live_diff', task_id: 'T-1', diff: LIVE_DIFF, truncated: false, updated_at: '2026-12-25T08:01:00.000Z' });
    // 乙数据源到齐：PR 式逐文件 +/− 取代事件时间线
    await waitFor(() => expect(within(screen.getByTestId('changes-panel')).getByTestId('changes-file-0')).toHaveTextContent('src/panel.tsx'));
    expect(within(screen.getByTestId('changes-panel')).queryByText(/次改动/)).toBeNull();
    expect(within(screen.getByTestId('changes-panel')).getByText('+1')).toBeInTheDocument();

    // 截断标注：truncated=true 帧
    lastSocket().simulateMessage({ type: 'task.live_diff', task_id: 'T-1', diff: LIVE_DIFF, truncated: true, updated_at: '2026-12-25T08:02:00.000Z' });
    await waitFor(() => expect(screen.getByTestId('changes-truncated')).toHaveTextContent('截断'));
    store.disconnect();
  });

  it('终态（done）但无 diff_snapshot（live_diff 终态清列语义）→ 变更卡不渲染（最终卡以 diff_snapshot 为权威）', async () => {
    renderDetail(detailRoutes({ task: { status: 'done', live_diff: LIVE_DIFF, live_diff_truncated: 1, live_diff_at: '2026-12-25 08:00:00' } }));
    await screen.findByTestId('message-thread');
    await waitFor(() => expect(screen.queryByTestId('changes-panel')).toBeNull());
  });

  it('旧 hub 无 live_diff 列（undefined）→ 不渲染 Changes 卡、不崩溃', async () => {
    renderDetail(detailRoutes({ task: { live_diff: undefined } }));
    await screen.findByTestId('message-thread');
    expect(screen.queryByTestId('changes-panel')).toBeNull();
  });
});
