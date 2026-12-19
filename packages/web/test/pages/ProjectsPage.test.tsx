import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProjectsPage } from '../../src/pages/ProjectsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';

function renderProjects(): { calls: ReturnType<typeof fakeApi>['calls'] } {
  let createdNow = false;
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/projects') {
      return {
        body: {
          projects: createdNow
            ? [project({ id: 1 }), project({ id: 2, name: 'proj-b' })]
            : [project({ id: 1 })],
        },
      };
    }
    if (call.method === 'POST' && call.path === '/api/projects') {
      createdNow = true;
      return { status: 201, body: { project: project({ id: 2, name: 'proj-b' }) } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <ProjectsPage />
      </AuthProvider>
    </SocketProvider>,
  );
  return { calls };
}

describe('ProjectsPage', () => {
  it('列表渲染项目（名称/仓库路径/基线分支）', async () => {
    renderProjects();
    const row = await screen.findByTestId('project-row-1');
    expect(row).toHaveTextContent('proj-a');
    expect(row).toHaveTextContent('/srv/repos/a');
    expect(row).toHaveTextContent('main');
  });

  it('创建项目 → POST /api/projects 完整字段 → 列表刷新', async () => {
    const user = userEvent.setup();
    const { calls } = renderProjects();
    await screen.findByTestId('project-row-1');
    await user.type(screen.getByTestId('project-name'), 'proj-b');
    await user.type(screen.getByTestId('project-repo-path'), '/srv/repos/b');
    await user.type(screen.getByTestId('project-base-branch'), 'develop');
    await user.type(screen.getByTestId('project-color'), '#ff0000');
    await user.type(screen.getByTestId('project-description'), 'desc');
    await user.click(screen.getByTestId('project-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/projects')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'proj-b',
      repo_path: '/srv/repos/b',
      base_branch: 'develop',
      color: '#ff0000',
      description: 'desc',
    });
    await waitFor(() => expect(screen.getByTestId('project-row-2')).toBeInTheDocument());
  });

  it('必填缺失 → 校验错误，不发 POST', async () => {
    const user = userEvent.setup();
    const { calls } = renderProjects();
    await screen.findByTestId('project-row-1');
    await user.type(screen.getByTestId('project-name'), 'x');
    await user.click(screen.getByTestId('project-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('可选字段留空时不发送（后端 .strict() + 可选键）', async () => {
    const user = userEvent.setup();
    const { calls } = renderProjects();
    await screen.findByTestId('project-row-1');
    await user.type(screen.getByTestId('project-name'), 'minimal');
    await user.type(screen.getByTestId('project-repo-path'), '/srv/r');
    await user.type(screen.getByTestId('project-base-branch'), 'main');
    await user.click(screen.getByTestId('project-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'minimal',
      repo_path: '/srv/r',
      base_branch: 'main',
    });
  });

  it('后端不支持更新/删除 → 页面不渲染编辑/删除入口（契约偏差见报告）', async () => {
    renderProjects();
    await screen.findByTestId('project-row-1');
    const row = screen.getByTestId('project-row-1');
    expect(within(row).queryByTestId('project-edit-1')).toBeNull();
    expect(within(row).queryByTestId('project-delete-1')).toBeNull();
  });
});