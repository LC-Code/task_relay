import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthProvider } from '../../src/state/auth';
import { useProjectFilter } from '../../src/state/projectFilter';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeHandler, type FakeRouteResult } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';

const ME = { id: 1, email: 'a@b.co', name: 'A', role: 'user' };

/** 探针组件：暴露 hook 状态与操作供断言 */
function Probe(): ReactElement {
  const state = useProjectFilter();
  return (
    <div>
      <span data-testid="project-count">{state.projects === null ? 'null' : String(state.projects.length)}</span>
      <span data-testid="selected">{String(state.selectedId)}</span>
      <button type="button" data-testid="select-1" onClick={() => state.selectProject(1)}>
        select
      </button>
      <button type="button" data-testid="select-null" onClick={() => state.selectProject(null)}>
        clear
      </button>
      <button type="button" data-testid="refresh" onClick={state.refresh}>
        refresh
      </button>
    </div>
  );
}

function renderProbe(handler: FakeHandler): void {
  fakeApi(handler);
  render(
    <AuthProvider client={new ApiClient()}>
      <Probe />
    </AuthProvider>,
  );
}

const route = (projectsResult: () => FakeRouteResult): FakeHandler => (call) => {
  if (call.method === 'GET' && call.path === '/api/auth/me') return { body: { user: ME } };
  if (call.method === 'GET' && call.path === '/api/projects') return projectsResult();
  return { status: 404, body: { error: 'not_found' } };
};

describe('useProjectFilter 侧栏项目过滤状态', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(TOKEN_KEY, 'tok');
  });

  it('认证后拉取项目列表；选中/清除选择生效', async () => {
    const user = userEvent.setup();
    renderProbe(route(() => ({ body: { projects: [project({ id: 1 }), project({ id: 2 })] } })));
    await waitFor(() => expect(screen.getByTestId('project-count')).toHaveTextContent('2'));
    expect(screen.getByTestId('selected')).toHaveTextContent('null');
    await user.click(screen.getByTestId('select-1'));
    expect(screen.getByTestId('selected')).toHaveTextContent('1');
    await user.click(screen.getByTestId('select-null'));
    expect(screen.getByTestId('selected')).toHaveTextContent('null');
  });

  it('项目列表加载失败 → 回落空列表（侧栏显示暂无项目而非卡加载）', async () => {
    renderProbe(route(() => ({ status: 500, body: { error: 'boom' } })));
    await waitFor(() => expect(screen.getByTestId('project-count')).toHaveTextContent('0'));
  });

  it('refresh 后选中项目已不存在（他端删除）→ 选择回落全部', async () => {
    const user = userEvent.setup();
    let list: unknown[] = [project({ id: 1 }), project({ id: 2 })];
    renderProbe(route(() => ({ body: { projects: list } })));
    await waitFor(() => expect(screen.getByTestId('project-count')).toHaveTextContent('2'));
    await user.click(screen.getByTestId('select-1'));
    expect(screen.getByTestId('selected')).toHaveTextContent('1');
    list = [project({ id: 2 })];
    await user.click(screen.getByTestId('refresh'));
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('null'));
  });
});