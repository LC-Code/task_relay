/**
 * 第三方验收：看板泳道映射（PRD F3/M8）+ task.created 实时入板契约对拍。
 * PRD F3 定案：待领=pending；执行=assigned+running；待确认=waiting_confirm；交付=done；
 * 终止=failed+cancelled+interrupted。
 * 契约对拍基准：hub rest.ts:166 推送 {type:'task.created', task: res.task}——res.task 为完整 TaskRow。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { KANBAN_LANES, TASK_STATUSES, laneOf } from '@taskrelay/shared';
import { BoardPage } from '../../src/pages/BoardPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import {
  TpMockWebSocket,
  tpFakeApi,
  tpInstallWebSocket,
  tpLastSocket,
  tpProject,
  tpRouteTable,
  tpTask,
} from './tp-harness';

const LANE_OF_TASK = {
  pending: 'pending_claim',
  assigned: 'executing',
  running: 'executing',
  waiting_confirm: 'waiting_confirm',
  done: 'delivered',
  failed: 'terminated',
  cancelled: 'terminated',
  interrupted: 'terminated',
} as const;

describe('[TP] 泳道映射纯函数对拍 PRD F3/M8', () => {
  it('KANBAN_LANES 五泳道成员与 PRD 定案逐项一致', () => {
    expect([...KANBAN_LANES.pending_claim]).toEqual(['pending']);
    expect([...KANBAN_LANES.executing]).toEqual(['assigned', 'running']);
    expect([...KANBAN_LANES.waiting_confirm]).toEqual(['waiting_confirm']);
    expect([...KANBAN_LANES.delivered]).toEqual(['done']);
    expect([...KANBAN_LANES.terminated]).toEqual(['failed', 'cancelled', 'interrupted']);
  });

  it('8 个状态全部有泳道归属且归属唯一（partition，laneOf 不抛错）', () => {
    const seen = new Map<string, string[]>();
    for (const status of TASK_STATUSES) {
      const lane = laneOf(status);
      expect(lane).toBe(LANE_OF_TASK[status]);
      seen.set(lane, [...(seen.get(lane) ?? []), status]);
    }
    // 唯一性：任一状态不出现在两个泳道
    const all = [...seen.values()].flat();
    expect(new Set(all).size).toBe(TASK_STATUSES.length);
    expect(all.sort()).toEqual([...TASK_STATUSES].sort());
  });
});

function makeTestStore(): UserSocketStore {
  return new UserSocketStore({
    fetchTicket: async () => 'tk-tp',
    socketFactory: (url) => new TpMockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 5,
  });
}

function renderBoard(tasks: ReturnType<typeof tpTask>[], store: UserSocketStore | null = null) {
  tpFakeApi(
    tpRouteTable({
      'GET /api/projects': { body: { projects: [tpProject({ id: 1 })] } },
      'GET /api/agents': { body: { agents: [] } },
      'GET /api/tasks': { body: { tasks } },
    }),
  );
  return render(
    <SocketProvider store={store}>
      <AuthProvider client={new ApiClient()}>
        <BoardPage />
      </AuthProvider>
    </SocketProvider>,
  );
}

describe('[TP] BoardPage 组件级泳道渲染', () => {
  beforeEach(() => {
    localStorage.clear();
    tpInstallWebSocket();
  });

  it('8 状态任务各归其泳道（项目列 × 状态泳道，PRD F8）', async () => {
    const statuses = Object.keys(LANE_OF_TASK) as Array<keyof typeof LANE_OF_TASK>;
    const tasks = statuses.map((s, i) =>
      tpTask({ id: 100 + i, public_id: `T-${200 + i}`, status: s as never, title: `task-${s}` }),
    );
    renderBoard(tasks);
    await screen.findByTestId('task-T-200');
    const projectCol = screen.getByTestId('project-1');
    for (let i = 0; i < statuses.length; i++) {
      const lane = LANE_OF_TASK[statuses[i]];
      const laneEl = within(projectCol).getByTestId(`lane-${lane}`);
      expect(laneEl).toContainElement(screen.getByTestId(`task-T-${200 + i}`));
    }
    // 五泳道齐全
    for (const lane of ['pending_claim', 'executing', 'waiting_confirm', 'delivered', 'terminated']) {
      expect(within(projectCol).getByTestId(`lane-${lane}`)).toBeInTheDocument();
    }
  });

  it('[缺陷复现 B1] task.created 帧按 hub 实际形状（完整 TaskRow 含 project_id）→ 卡片应落入对应项目列泳道', async () => {
    // hub rest.ts:166：wsHub.pushUser(user_id, { type:'task.created', task: res.task })
    // res.task = getTask(...) 完整 TaskRow（含 project_id/priority/auto_commit_push 等全部列）。
    // PRD F8：看板 = 项目列 × 状态泳道。远端（其它设备/会话）创建的任务应实时进入其项目列。
    // 现状（验收时）：BoardPage frameTaskToTask 只保留 id/public_id/title/status，
    // 硬编码 project_id:-1 → 卡片落入「未归类」孤儿列，项目列不显示（刷新/重连后才复位）。
    const store = makeTestStore();
    renderBoard([tpTask({ public_id: 'T-1', status: 'pending' })], store);
    await screen.findByTestId('task-T-1');
    store.connect();
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(1));
    tpLastSocket().simulateOpen();
    tpLastSocket().simulateMessage({
      type: 'task.created',
      task: tpTask({
        id: 999,
        public_id: 'T-9',
        title: '远端创建的实时任务',
        status: 'pending',
        project_id: 1,
        priority: 'high',
        auto_commit_push: 1,
      }),
    });
    await waitFor(() => expect(screen.getByTestId('task-T-9')).toBeInTheDocument());
    const projectCol = screen.getByTestId('project-1');
    expect(
      within(projectCol).getByTestId('lane-pending_claim'),
      'task.created（hub 实际推送含 project_id 的完整行）应使卡片进入项目列，而非未归类列',
    ).toContainElement(screen.getByTestId('task-T-9'));
    store.disconnect();
  });

  it('WS 重连 → 看板 REST 全量校准（重新拉取 tasks/projects/agents）', async () => {
    const store = makeTestStore();
    const { calls } = tpFakeApi(
      tpRouteTable({
        'GET /api/projects': { body: { projects: [tpProject({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [tpTask({ public_id: 'T-1' })] } },
      }),
    );
    render(
      <SocketProvider store={store}>
        <AuthProvider client={new ApiClient()}>
          <BoardPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('task-T-1');
    store.connect();
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(1));
    tpLastSocket().simulateOpen();
    const before = calls.filter((c) => c.path === '/api/tasks').length;
    tpLastSocket().simulateClose(1006);
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(2));
    tpLastSocket().simulateOpen();
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/tasks').length).toBeGreaterThan(before));
    store.disconnect();
  });
});