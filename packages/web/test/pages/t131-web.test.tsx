/**
 * T-131 Web 侧：项目编辑对话框远程地址清单（每行一个 + 凭据拒收 + repo_path 可选）
 * 与 Agent 编辑弹窗本地路径覆盖（有效值/来源展示 + 重新 clone 按钮）。
 */
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProjectsPage } from '../../src/pages/ProjectsPage';
import { AgentEditModal } from '../../src/components/AgentEditModal';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi } from '../helpers/fakeApi';
import { agent, project } from '../helpers/fixtures';

describe('ProjectsPage 远程地址清单（T-131）', () => {
  function renderProjects(patch: (call: Parameters<Parameters<typeof fakeApi>[0]>[0]) => { status?: number; body: unknown }): { calls: ReturnType<typeof fakeApi>['calls'] } {
    const { calls } = fakeApi(patch);
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <ProjectsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    return { calls };
  }

  it('创建项目：remotes 每行一个提交为有序数组；repo_path 留空不下发', async () => {
    const { calls } = renderProjects((call) => {
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [] } };
      if (call.method === 'POST' && call.path === '/api/projects') return { status: 201, body: { project: project({ id: 2 }) } };
      return { status: 404, body: { error: 'not_found' } };
    });
    await userEvent.click(await screen.findByRole('button', { name: '创建项目' }));
    const name = await screen.findByTestId('project-name');
    await userEvent.type(name, 'p-remotes');
    const branch = screen.getByTestId('project-base-branch');
    await userEvent.type(branch, 'main');
    const remotes = screen.getByTestId('project-remotes');
    await userEvent.type(remotes, 'git@github.com:a/b.git\nhttps://gitee.com/a/b.git');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.path === '/api/projects');
      expect(post).toBeTruthy();
      const body = post!.body as { remotes?: string[]; repo_path?: string };
      expect(body.remotes).toEqual(['git@github.com:a/b.git', 'https://gitee.com/a/b.git']);
      expect(body.repo_path).toBeUndefined();
    });
  });

  it('凭据形态远程地址 → 表单报错拒收', async () => {
    renderProjects((call) => {
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    await userEvent.click(await screen.findByRole('button', { name: '创建项目' }));
    await userEvent.type(await screen.findByTestId('project-name'), 'p-cred');
    await userEvent.type(screen.getByTestId('project-base-branch'), 'main');
    await userEvent.type(screen.getByTestId('project-remotes'), 'https://user:pass@github.com/a/b.git');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(screen.getByText(/不得携带凭据/)).toBeTruthy());
  });

  it('编辑项目：remotes 列回填换行拼接；repo_path 空显示回退未配置', async () => {
    renderProjects((call) => {
      if (call.method === 'GET' && call.path === '/api/projects') {
        return { body: { projects: [project({ id: 1, repo_path: '', remotes: ['git@github.com:a/b.git', 'https://gitee.com/a/b.git'] })] } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    expect(await screen.findByText('回退未配置')).toBeTruthy();
    await userEvent.click(await screen.findByTestId('project-edit-1'));
    const textarea = (await screen.findByTestId('project-remotes')) as HTMLTextAreaElement;
    expect(textarea.value).toBe('git@github.com:a/b.git\nhttps://gitee.com/a/b.git');
  });
});

describe('AgentEditModal 本地路径覆盖与重 clone（T-131）', () => {
  function renderModal(over: Partial<ReturnType<typeof agent>>): { calls: ReturnType<typeof fakeApi>['calls'] } {
    const { calls } = fakeApi((call) => {
      if (call.method === 'PATCH' && call.path === '/api/agents/10') return { body: { agent: agent(over) } };
      if (call.method === 'PUT' && call.path === '/api/agents/10/install-config') return { body: {} };
      if (call.method === 'POST' && call.path === '/api/agents/10/reclone') return { body: { ok: true } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentEditModal agent={agent({ status: 'online', ...over })} projects={[project({ id: 1, repo_path: '/srv/repos/a' })]} onDone={() => undefined} onClose={() => undefined} />
        </AuthProvider>
      </SocketProvider>,
    );
    return { calls };
  }

  it('有效值展示来源链：无覆盖无自报 → 项目回退', async () => {
    renderModal({});
    const eff = await screen.findByTestId('agent-repo-path-effective');
    expect(eff.textContent).toContain('/srv/repos/a');
    expect(eff.textContent).toContain('项目回退');
  });

  it('自报值优先于项目回退；warnings 列表展示', async () => {
    renderModal({ repo_path_self: '/home/u/repos/p1', repo_path_warnings: ['git remote 与项目远程清单不匹配：/home/u/repos/p1'] });
    const eff = await screen.findByTestId('agent-repo-path-effective');
    expect(eff.textContent).toContain('/home/u/repos/p1');
    expect(eff.textContent).toContain('agent 自报');
    const warns = screen.getByTestId('agent-repo-path-warnings');
    expect(warns.textContent).toContain('不匹配');
  });

  it('覆盖输入提交 PATCH repo_path；重新 clone 按钮下发 reclone', async () => {
    const { calls } = renderModal({ repo_path: '/web/override' });
    const input = (await screen.findByTestId('agent-edit-repo-path')) as HTMLInputElement;
    expect(input.value).toBe('/web/override');
    await userEvent.clear(input);
    await userEvent.type(input, '/new/path');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      const patch = calls.find((c) => c.method === 'PATCH' && c.path === '/api/agents/10');
      expect((patch!.body as { repo_path?: string }).repo_path).toBe('/new/path');
    });
    const reclone = await screen.findByTestId('agent-reclone');
    await userEvent.click(reclone);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/agents/10/reclone')).toBe(true));
  });
});