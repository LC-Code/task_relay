import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProjectsPage } from '../../src/pages/ProjectsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';
import type { Project } from '../../src/api/types';

function renderProjects(
  props: Partial<Parameters<typeof ProjectsPage>[0]> = {},
  initialProjects?: Project[],
): { calls: ReturnType<typeof fakeApi>['calls'] } {
  let createdNow = false;
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/projects') {
      return {
        body: {
          projects:
            initialProjects ??
            (createdNow ? [project({ id: 1 }), project({ id: 2, name: 'proj-b' })] : [project({ id: 1 })]),
        },
      };
    }
    if (call.method === 'POST' && call.path === '/api/projects') {
      createdNow = true;
      return { status: 201, body: { project: project({ id: 2, name: 'proj-b' }) } };
    }
    if (call.method === 'PATCH' && call.path === '/api/projects/1') {
      return { body: { project: project({ id: 1, name: (call.body as { name?: string }).name ?? 'proj-a' }) } };
    }
    if (call.method === 'DELETE' && call.path === '/api/projects/1') {
      return { status: 409, body: { error: 'project_in_use' } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <ProjectsPage {...props} />
      </AuthProvider>
    </SocketProvider>,
  );
  return { calls };
}

describe('ProjectsPage', () => {
  it('名称列带项目头像（T-95：字母=首字符、底色=color 字段）', async () => {
    renderProjects();
    const row = await screen.findByTestId('project-row-1');
    const avatar = within(row).getByTestId('project-avatar-1');
    expect(avatar).toHaveTextContent('P'); // proj-a → P
    expect(avatar).toHaveStyle({ background: 'rgb(34, 197, 94)' }); // fixture color #22c55e
  });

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
    await user.click(screen.getByTestId('project-create-open'));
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
    await user.click(screen.getByTestId('project-create-open'));
    await user.type(screen.getByTestId('project-name'), 'x');
    await user.click(screen.getByTestId('project-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('可选字段留空时不发送（后端 .strict() + 可选键）', async () => {
    const user = userEvent.setup();
    const { calls } = renderProjects();
    await screen.findByTestId('project-row-1');
    await user.click(screen.getByTestId('project-create-open'));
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

  it('编辑 → 弹窗预填 → PATCH 提交', async () => {
    const user = userEvent.setup();
    const { calls } = renderProjects();
    await screen.findByTestId('project-row-1');
    await user.click(screen.getByTestId('project-edit-1'));
    const modal = await screen.findByTestId('project-form-modal');
    expect(within(modal).getByTestId('project-name')).toHaveValue('proj-a');
    await user.clear(within(modal).getByTestId('project-name'));
    await user.type(within(modal).getByTestId('project-name'), 'renamed');
    await user.click(within(modal).getByTestId('project-create-submit'));
    await waitFor(() => {
      const patch = calls.find((c) => c.method === 'PATCH' && c.path === '/api/projects/1');
      expect(patch?.body).toMatchObject({ name: 'renamed' });
    });
  });

  it('合入分支/测试命令（T-114）：创建随 POST 下发；留空不发送', async () => {
    const user = userEvent.setup();
    const { calls } = renderProjects();
    await screen.findByTestId('project-row-1');
    await user.click(screen.getByTestId('project-create-open'));
    await user.type(screen.getByTestId('project-name'), 'proj-c');
    await user.type(screen.getByTestId('project-repo-path'), '/srv/repos/c');
    await user.type(screen.getByTestId('project-base-branch'), 'main');
    await user.type(screen.getByTestId('project-merge-branch'), 'release');
    await user.type(screen.getByTestId('project-test-command'), 'npm run test');
    await user.click(screen.getByTestId('project-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/projects')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({
      name: 'proj-c',
      merge_branch: 'release',
      test_command: 'npm run test',
    });
  });

  it('编辑预填合入分支/测试命令 → PATCH 提交；留空字段 → null 清除', async () => {
    const user = userEvent.setup();
    const { calls } = renderProjects(
      {},
      [project({ id: 1, merge_branch: 'release', test_command: 'npm t' })],
    );
    await screen.findByTestId('project-row-1');
    await user.click(screen.getByTestId('project-edit-1'));
    const modal = await screen.findByTestId('project-form-modal');
    expect(within(modal).getByTestId('project-merge-branch')).toHaveValue('release');
    expect(within(modal).getByTestId('project-test-command')).toHaveValue('npm t');
    await user.clear(within(modal).getByTestId('project-merge-branch'));
    await user.type(within(modal).getByTestId('project-merge-branch'), 'hotfix');
    await user.clear(within(modal).getByTestId('project-test-command')); // 留空 → null 清除语义
    await user.click(within(modal).getByTestId('project-create-submit'));
    await waitFor(() => {
      const patch = calls.find((c) => c.method === 'PATCH' && c.path === '/api/projects/1');
      expect(patch?.body).toMatchObject({ merge_branch: 'hotfix', test_command: null });
    });
  });

  it('删除被引用项目（409）→ 横幅提示引用冲突', async () => {
    const user = userEvent.setup();
    renderProjects();
    await screen.findByTestId('project-row-1');
    await user.click(screen.getByTestId('project-delete-1'));
    const confirm = await screen.findByTestId('project-delete-confirm');
    await user.click(within(confirm).getByTestId('project-delete-confirm-yes'));
    await waitFor(() => expect(screen.getByTestId('projects-page')).toHaveTextContent('引用'));
  });

  it('表格单元格携带 data-label（移动端卡片化布局的字段名来源）', async () => {
    renderProjects();
    const row = await screen.findByTestId('project-row-1');
    const labels = Array.from(row.querySelectorAll('td'), (td) => td.getAttribute('data-label'));
    expect(labels).toEqual(['名称', '仓库路径', '基线分支', '描述', null]);
  });

});
describe('ProjectsPage 全局项目过滤联动', () => {
  it('创建项目成功 → 调用 onProjectsChanged 通知侧栏项目区刷新', async () => {
    const user = userEvent.setup();
    const onProjectsChanged = vi.fn();
    renderProjects({ onProjectsChanged });
    await user.click(screen.getByTestId('project-create-open'));
    await user.type(screen.getByTestId('project-name'), 'proj-b');
    await user.type(screen.getByTestId('project-repo-path'), '/srv/repos/b');
    await user.type(screen.getByTestId('project-base-branch'), 'develop');
    await user.click(screen.getByTestId('project-create-submit'));
    await waitFor(() => expect(onProjectsChanged).toHaveBeenCalledOnce());
  });
});
