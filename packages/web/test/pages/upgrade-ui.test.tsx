/**
 * 升级通道与取消回滚 UI（docs/agent-upgrade.md §4/§8/§9 二期）：
 * - AgentsPage：推送状态机徽章（已下发/升级中/等待任务完成/升级失败）+ 强制升级按钮与确认框；
 * - TaskDetailPage：「取消并回滚」独立入口（running/waiting_confirm + agent caps）→ 对话框复选框 → POST cancel {rollback}；
 *   无 caps 旧 agent → 提示版本过旧、降级普通取消；
 * - BoardPage：便签「取消」动作 → 确认框（running 附回滚复选框）。
 * tp- 契约（taskDetail.tp：cancel-task 单击即 POST 普通取消）不受影响——回滚为独立入口。
 */
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentsPage } from '../../src/pages/AgentsPage';
import { BoardPage } from '../../src/pages/BoardPage';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeCall, type FakeHandler, type FakeRouteResult } from '../helpers/fakeApi';
import { agent, project, task } from '../helpers/fixtures';

function renderPage(ui: React.ReactElement): void {
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>{ui}</AuthProvider>
    </SocketProvider>,
  );
}

/* ---------- AgentsPage：推送状态机徽章 + 强制升级 ---------- */

function agentsRoutes(agents: Array<Partial<ReturnType<typeof agent>>>, extra?: (call: FakeCall) => FakeRouteResult | undefined): FakeHandler {
  const base = routeTable({
    'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' })] } },
    'GET /api/agents': { body: { agents: agents.map((a) => agent(a)) } },
    'GET /api/tasks': { body: { tasks: [] } },
    'POST /api/agents/10/force-upgrade': { body: { ok: true, cancelled: ['T-1', 'T-2'] } },
  });
  return (call) => extra?.(call) ?? base(call);
}

describe('AgentsPage 推送状态机徽章（§6）', () => {
  it('pushed → 已下发徽章（版本列）', async () => {
    fakeApi(agentsRoutes([{ id: 10, version: '0.1.0', upgrade_status: 'behind', needs_upgrade: true, upgrade_state: 'pushed' }]));
    renderPage(<AgentsPage />);
    const row = await screen.findByTestId('agent-row-10');
    expect(within(row).getByTestId('agent-upgrade-badge-10')).toHaveTextContent('已下发');
  });

  it('draining → 「等待任务完成」+ tooltip 等待清单；accepted/done → 「升级中」', async () => {
    fakeApi(
      agentsRoutes([
        {
          id: 10,
          version: '0.1.0',
          upgrade_status: 'behind',
          needs_upgrade: true,
          upgrade_state: 'draining',
          upgrade_info: { running: ['T-1', 'T-2'], chat: 1 },
        },
      ]),
    );
    renderPage(<AgentsPage />);
    const badge = await screen.findByTestId('agent-upgrade-badge-10');
    expect(badge).toHaveTextContent('等待任务完成');
    expect(badge).toHaveAttribute('title', expect.stringContaining('T-1、T-2'));

    fakeApi(agentsRoutes([{ id: 10, version: '0.1.0', upgrade_status: 'behind', needs_upgrade: true, upgrade_state: 'done' }]));
    renderPage(<AgentsPage />);
    await waitFor(() => expect(screen.getAllByTestId('agent-upgrade-badge-10').some((b) => b.textContent === '升级中')).toBe(true));
  });

  it('failed → 「升级失败」+ tooltip 含 stage/error', async () => {
    fakeApi(
      agentsRoutes([
        {
          id: 10,
          version: '0.1.0',
          upgrade_status: 'behind',
          needs_upgrade: true,
          upgrade_state: 'failed',
          upgrade_info: { stage: 'verify', error: 'sha256 mismatch' },
        },
      ]),
    );
    renderPage(<AgentsPage />);
    const badge = await screen.findByTestId('agent-upgrade-badge-10');
    expect(badge).toHaveTextContent('升级失败');
    expect(badge).toHaveAttribute('title', expect.stringContaining('verify'));
    expect(badge).toHaveAttribute('title', expect.stringContaining('sha256 mismatch'));
  });

  it('强制升级：推送进行中 + 落后 → 按钮 → 确认框列出受影响任务 → 确认 POST force-upgrade', async () => {
    const user = userEvent.setup();
    const posts: FakeCall[] = [];
    fakeApi(
      agentsRoutes(
        [{ id: 10, version: '0.1.0', upgrade_status: 'behind', needs_upgrade: true, upgrade_state: 'draining', upgrade_info: { running: ['T-1'], chat: 0 } }],
        (call) => {
          if (call.method === 'POST' && call.path === '/api/agents/10/force-upgrade') posts.push(call);
          if (call.method === 'GET' && call.path === '/api/tasks') {
            return {
              body: {
                tasks: [
                  task({ id: 1, public_id: 'T-1', agent_id: 10, status: 'running', title: '在跑任务' }),
                  task({ id: 2, public_id: 'T-2', agent_id: 10, status: 'waiting_confirm', title: '待确认任务' }),
                  task({ id: 3, public_id: 'T-3', agent_id: 99, status: 'running', title: '他人任务' }),
                  task({ id: 4, public_id: 'T-4', agent_id: 10, status: 'pending', title: '未执行' }),
                ],
              },
            };
          }
          return undefined;
        },
      ),
    );
    renderPage(<AgentsPage />);
    const btn = await screen.findByTestId('agent-force-upgrade-10');
    await user.click(btn);
    const modal = await screen.findByTestId('agent-force-upgrade-modal');
    const list = within(modal).getByTestId('agent-force-upgrade-affected');
    expect(list).toHaveTextContent('T-1');
    expect(list).toHaveTextContent('待确认任务');
    expect(list).not.toHaveTextContent('T-3'); // 仅本 agent 受影响任务
    expect(list).not.toHaveTextContent('T-4'); // pending 未执行不列入
    await user.click(within(modal).getByTestId('agent-force-upgrade-confirm'));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.path).toBe('/api/agents/10/force-upgrade');
  });

  it('无推送进行中（落后但 state null）→ 无强制升级按钮（仅手动升级路径）', async () => {
    fakeApi(agentsRoutes([{ id: 10, version: '0.1.0', upgrade_status: 'behind', needs_upgrade: true, upgrade_state: null }]));
    renderPage(<AgentsPage />);
    await screen.findByTestId('agent-row-10');
    expect(screen.queryByTestId('agent-force-upgrade-10')).toBeNull();
    expect(screen.getByTestId('agent-upgrade-10')).toBeInTheDocument(); // 手动升级命令入口仍在
  });
});

/* ---------- TaskDetailPage：取消并回滚入口 ---------- */

function detailRoutes(
  taskOver: Partial<ReturnType<typeof task>>,
  agents: Array<Partial<ReturnType<typeof agent>>> = [],
  extra?: (call: FakeCall) => FakeRouteResult | undefined,
): FakeHandler {
  const base = routeTable({
    'GET /api/tasks/T-1': { body: { task: task({ public_id: 'T-1', ...taskOver }), messages: [], artifacts: [] } },
    'GET /api/tasks/T-1/events': { body: { events: [] } },
    'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
    'GET /api/agents': { body: { agents: agents.map((a) => agent(a)) } },
  });
  return (call) => extra?.(call) ?? base(call);
}

describe('TaskDetailPage 取消并回滚（§9）', () => {
  it('running + agent caps → 「取消并回滚」入口 → 对话框复选框缺省勾选 → 确认 POST cancel {rollback:true}', async () => {
    const user = userEvent.setup();
    const cancels: FakeCall[] = [];
    fakeApi(
      detailRoutes(
        { status: 'running', agent_id: 10 },
        [{ id: 10, caps: ['upgrade'] }],
        (call) => {
          if (call.method === 'POST' && call.path === '/api/tasks/T-1/cancel') {
            cancels.push(call);
            return { body: { wasRunning: true, rollback: true } };
          }
          return undefined;
        },
      ),
    );
    renderPage(<TaskDetailPage publicId="T-1" />);
    await user.click(await screen.findByTestId('cancel-rollback-task'));
    const dialog = await screen.findByTestId('cancel-rollback-dialog');
    const checkbox = within(dialog).getByTestId('cancel-rollback-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(true); // intent=rollback 缺省勾选
    expect(within(dialog).getByTestId('cancel-rollback-hint')).toBeInTheDocument();
    await user.click(within(dialog).getByTestId('cancel-dialog-confirm'));
    await waitFor(() => expect(cancels).toHaveLength(1));
    expect(cancels[0]?.body).toEqual({ rollback: true });
  });

  it('取消对话框内取消勾选 → POST cancel 空体（普通取消）', async () => {
    const user = userEvent.setup();
    const cancels: FakeCall[] = [];
    fakeApi(
      detailRoutes(
        { status: 'running', agent_id: 10 },
        [{ id: 10, caps: ['upgrade'] }],
        (call) => {
          if (call.method === 'POST' && call.path === '/api/tasks/T-1/cancel') {
            cancels.push(call);
            return { body: { wasRunning: true, rollback: false } };
          }
          return undefined;
        },
      ),
    );
    renderPage(<TaskDetailPage publicId="T-1" />);
    await user.click(await screen.findByTestId('cancel-rollback-task'));
    const dialog = await screen.findByTestId('cancel-rollback-dialog');
    await user.click(within(dialog).getByTestId('cancel-rollback-checkbox'));
    await user.click(within(dialog).getByTestId('cancel-dialog-confirm'));
    await waitFor(() => expect(cancels).toHaveLength(1));
    expect(cancels[0]?.body).toEqual({});
  });

  it('agent 无 caps（旧版本）→ 提示版本过旧，确认降级普通取消（空体）', async () => {
    const user = userEvent.setup();
    const cancels: FakeCall[] = [];
    fakeApi(
      detailRoutes(
        { status: 'waiting_confirm', agent_id: 10 },
        [{ id: 10 }], // 无 caps
        (call) => {
          if (call.method === 'POST' && call.path === '/api/tasks/T-1/cancel') {
            cancels.push(call);
            return { body: { wasRunning: false } };
          }
          return undefined;
        },
      ),
    );
    renderPage(<TaskDetailPage publicId="T-1" />);
    await user.click(await screen.findByTestId('cancel-rollback-task'));
    const dialog = await screen.findByTestId('cancel-rollback-dialog');
    expect(within(dialog).queryByTestId('cancel-rollback-checkbox')).toBeNull();
    expect(within(dialog).getByTestId('cancel-rollback-unsupported')).toHaveTextContent('版本过旧');
    await user.click(within(dialog).getByTestId('cancel-dialog-confirm'));
    await waitFor(() => expect(cancels).toHaveLength(1));
    expect(cancels[0]?.body).toEqual({});
  });

  it('pending / done 任务 → 无「取消并回滚」入口；tp- 契约主按钮（即时普通取消）不受影响', async () => {
    const user = userEvent.setup();
    const cancels: FakeCall[] = [];
    fakeApi(
      detailRoutes(
        { status: 'pending', agent_id: null },
        [],
        (call) => {
          if (call.method === 'POST' && call.path === '/api/tasks/T-1/cancel') {
            cancels.push(call);
            return { body: { wasRunning: false } };
          }
          return undefined;
        },
      ),
    );
    renderPage(<TaskDetailPage publicId="T-1" />);
    await screen.findByTestId('cancel-task');
    expect(screen.queryByTestId('cancel-rollback-task')).toBeNull();
    // 主按钮单击即 POST（tp- taskDetail 契约）
    await user.click(screen.getByTestId('cancel-task'));
    await waitFor(() => expect(cancels).toHaveLength(1));
    expect(cancels[0]?.body).toEqual({});
  });
});

/* ---------- BoardPage：便签取消动作 + 回滚复选框 ---------- */

describe('BoardPage 取消并回滚入口（§9 看板）', () => {
  it('running 便签「取消」动作 → 确认框附回滚复选框（缺省不勾）→ 勾选确认 POST {rollback:true}', async () => {
    const user = userEvent.setup();
    const cancels: FakeCall[] = [];
    fakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/tasks/T-1/cancel') {
        cancels.push(call);
        return { body: { wasRunning: true, rollback: true } };
      }
      if (call.method === 'GET' && call.path === '/api/tasks') {
        return { body: { tasks: [task({ id: 1, public_id: 'T-1', status: 'running', agent_id: 10, project_id: 1 })] } };
      }
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [agent({ id: 10, caps: ['upgrade'] })] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    renderPage(<BoardPage />);
    await user.click(await screen.findByTestId('cancel-T-1'));
    const dialog = await screen.findByTestId('cancel-task-dialog');
    const checkbox = within(dialog).getByTestId('cancel-rollback-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false); // intent=cancel 缺省不勾
    await user.click(checkbox);
    await user.click(within(dialog).getByTestId('cancel-dialog-confirm'));
    await waitFor(() => expect(cancels).toHaveLength(1));
    expect(cancels[0]?.body).toEqual({ rollback: true });
  });

  it('pending 便签取消确认框无回滚复选框（未执行无更改）', async () => {
    const user = userEvent.setup();
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/tasks') {
        return { body: { tasks: [task({ id: 2, public_id: 'T-2', status: 'pending', agent_id: null, project_id: 1 })] } };
      }
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [agent({ id: 10, caps: ['upgrade'] })] } };
      if (call.method === 'POST') return { body: { wasRunning: false } };
      return { status: 404, body: { error: 'not_found' } };
    });
    renderPage(<BoardPage />);
    await user.click(await screen.findByTestId('cancel-T-2'));
    const dialog = await screen.findByTestId('cancel-task-dialog');
    expect(within(dialog).queryByTestId('cancel-rollback-checkbox')).toBeNull();
    expect(within(dialog).getByTestId('cancel-dialog-confirm')).toBeInTheDocument();
  });
});