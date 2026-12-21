import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ArchivePage } from '../../src/pages/ArchivePage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeCall, type FakeHandler, type FakeRouteResult } from '../helpers/fakeApi';
import { project, task } from '../helpers/fixtures';

function renderArchive(routes: FakeHandler, selectedProjectId?: number) {
  const fa = fakeApi(routes);
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <ArchivePage selectedProjectId={selectedProjectId} />
      </AuthProvider>
    </SocketProvider>,
  );
  return fa;
}

function archiveRoutes(
  over: { tasks?: Array<ReturnType<typeof task>>; extra?: (call: FakeCall) => FakeRouteResult | undefined } = {},
): FakeHandler {
  const base = routeTable({
    'GET /api/projects': { body: { projects: [project()] } },
    'GET /api/tasks': { body: { tasks: over.tasks ?? [] } },
  });
  return (call) => over.extra?.(call) ?? base(call);
}

const ARCHIVED = '2026-12-20T08:00:00.000Z';

describe('ArchivePage 归档管理', () => {
  it('渲染归档列表（编号/标题/状态徽章/项目名），请求带 archived=true', async () => {
    const { calls } = renderArchive(
      archiveRoutes({
        tasks: [
          task({ public_id: 'T-3', status: 'done', archived_at: ARCHIVED, project_id: 1 }),
          task({ public_id: 'T-4', status: 'cancelled', archived_at: ARCHIVED, project_id: 1 }),
        ],
      }),
    );
    expect(await screen.findByTestId('archive-row-T-3')).toBeInTheDocument();
    const row = screen.getByTestId('archive-row-T-4');
    expect(within(row).getByText('T-4')).toBeInTheDocument();
    expect(within(row).getByText('示例任务')).toBeInTheDocument();
    expect(within(row).getByText('已取消')).toBeInTheDocument();
    expect(within(row).getByText('proj-a')).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'T-4' })).toHaveAttribute('href', '#/task/T-4');
    const listCall = calls.find((c) => c.method === 'GET' && c.path.startsWith('/api/tasks'));
    expect(listCall?.url).toContain('archived=true');
  });

  it('空态提示', async () => {
    renderArchive(archiveRoutes({ tasks: [] }));
    expect(await screen.findByText('暂无归档任务')).toBeInTheDocument();
  });

  it('重新放入看板：点击 → POST unarchive 并重新加载列表', async () => {
    const user = userEvent.setup();
    const { calls } = renderArchive(
      archiveRoutes({
        tasks: [task({ public_id: 'T-3', status: 'done', archived_at: ARCHIVED })],
        extra: (c) =>
          c.method === 'POST' && c.path === '/api/tasks/T-3/unarchive' ? { body: { task: task({ public_id: 'T-3', status: 'done', archived_at: null }) } } : undefined,
      }),
    );
    const row = await screen.findByTestId('archive-row-T-3');
    await user.click(within(row).getByTestId('unarchive-button'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks/T-3/unarchive')).toBe(true));
    // 解档成功后重新拉取归档列表（该行消失）
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/tasks')).length).toBeGreaterThanOrEqual(2));
  });

  it('列表加载失败（projects 500）→ 显示错误横幅', async () => {
    renderArchive(
      archiveRoutes({
        extra: (c) => (c.path === '/api/projects' ? { status: 500, body: { error: 'boom' } } : undefined),
      }),
    );
    expect(await screen.findByTestId('archive-error')).toBeInTheDocument();
  });

  it('unarchive 失败（409）→ 显示错误提示', async () => {
    const user = userEvent.setup();
    renderArchive(
      archiveRoutes({
        tasks: [task({ public_id: 'T-3', status: 'done', archived_at: ARCHIVED })],
        extra: (c) => (c.method === 'POST' && c.path.endsWith('/unarchive') ? { status: 409, body: { error: 'not_archived' } } : undefined),
      }),
    );
    const row = await screen.findByTestId('archive-row-T-3');
    await user.click(within(row).getByTestId('unarchive-button'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
});
describe('ArchivePage 项目过滤（侧栏中部选择联动）', () => {
  it('选中项目 → 仅显示该项目归档任务，计数与过滤提示同步', async () => {
    renderArchive(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })] } },
        'GET /api/tasks': {
          body: {
            tasks: [
              task({ public_id: 'T-3', status: 'done', archived_at: ARCHIVED, project_id: 1 }),
              task({ public_id: 'T-4', status: 'done', archived_at: ARCHIVED, project_id: 2 }),
            ],
          },
        },
      }),
      2,
    );
    expect(await screen.findByTestId('archive-row-T-4')).toBeInTheDocument();
    expect(screen.queryByTestId('archive-row-T-3')).toBeNull();
    expect(screen.getByTestId('archive-project-filter')).toHaveTextContent('proj-b');
    expect(screen.getByTestId('archive-count')).toHaveTextContent('1 个任务');
  });

  it('未选择项目 → 全量归档且无过滤提示', async () => {
    renderArchive(archiveRoutes({ tasks: [task({ public_id: 'T-3', status: 'done', archived_at: ARCHIVED, project_id: 1 })] }));
    expect(await screen.findByTestId('archive-row-T-3')).toBeInTheDocument();
    expect(screen.queryByTestId('archive-project-filter')).toBeNull();
  });
});
