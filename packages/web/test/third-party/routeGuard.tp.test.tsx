/**
 * 第三方验收：路由级负向（team-lead 验收清单第 7 项）+ 认证错误文案对拍。
 * - 无 token 访问受保护视图（深链）→ 跳登录，且不发出任何受保护 API 请求
 * - 会话失效（启动 me() 401）→ 清 token 跳登录
 * - 非 admin 访问 #/admin → 无权提示
 * - 登录/注册错误 envelope → 用户文案（hub auth/routes.ts 实际 code 对拍：
 *   'invalid credentials'（含空格）/awaiting_approval(403)/account_disabled(403)/email_registered(409)）
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../src/App';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { tpFakeApi, tpInstallWebSocket, tpProject, tpRouteTable, tpTask } from './tp-harness';

const SHELL_USER = { id: 1, email: 'a@b.co', name: 'A', role: 'user' as const };

function shellRoutes(user: typeof SHELL_USER = SHELL_USER) {
  return tpRouteTable({
    'GET /api/auth/me': { body: { user } },
    'POST /api/ws/ticket': { body: { ticket: 'tk-tp', expires_in: 30 } },
    'GET /api/projects': { body: { projects: [tpProject({ id: 1 })] } },
    'GET /api/agents': { body: { agents: [] } },
    'GET /api/tasks': { body: { tasks: [tpTask({ public_id: 'T-1' })] } },
    'POST /api/auth/logout': { status: 204 },
  });
}

describe('[TP] 路由守卫负向', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    tpInstallWebSocket();
  });

  it('无 token 深链 #/task/T-1 → 跳 #/login，且不发出任务 API 请求', async () => {
    window.location.hash = '#/task/T-1';
    const { calls } = tpFakeApi(tpRouteTable({}));
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/login'));
    expect(await screen.findByLabelText('邮箱')).toBeInTheDocument();
    expect(calls.filter((c) => c.path.startsWith('/api/tasks'))).toEqual([]);
    expect(calls).toEqual([]); // 匿名启动零请求（无 token → 不调 me()）
  });

  it('无 token 深链 #/agents、#/schedules、#/admin → 一律跳 #/login', async () => {
    for (const hash of ['#/agents', '#/schedules', '#/admin']) {
      localStorage.clear();
      window.location.hash = hash;
      tpFakeApi(tpRouteTable({}));
      const view = render(<App client={new ApiClient()} />);
      await waitFor(() => expect(window.location.hash).toBe('#/login'));
      view.unmount();
    }
  });

  it('启动 me() 401（token 失效）→ 清 token、跳登录', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-stale');
    window.location.hash = '#/board';
    tpFakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/auth/me') return { status: 401, body: { error: 'unauthorized' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/login'));
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(await screen.findByLabelText('邮箱')).toBeInTheDocument();
  });

  it('已认证 role=user 直接访问 #/admin → 「无权访问管理员工具」，不渲染管理页', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    window.location.hash = '#/admin';
    tpFakeApi(shellRoutes());
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('无权访问管理员工具'));
    expect(screen.queryByTestId('admin-page')).toBeNull();
  });

  it('已认证访问 #/login → 规范化跳 #/board', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    window.location.hash = '#/login';
    tpFakeApi(shellRoutes());
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
  });

  it('非法 public_id 深链 #/task/not-a-valid-id → 页面不存在（路由形状校验）', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    window.location.hash = '#/task/../../etc';
    tpFakeApi(shellRoutes());
    render(<App client={new ApiClient()} />);
    await waitFor(() => expect(screen.getByText('页面不存在')).toBeInTheDocument());
  });
});

describe('[TP] 登录/注册错误文案对拍（hub auth/routes.ts 实际 code）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '#/login';
    tpInstallWebSocket();
  });

  async function submitLogin(user: ReturnType<typeof userEvent.setup>, email = 'a@b.co', password = 'wrongpass1') {
    await user.type(screen.getByLabelText('邮箱'), email);
    await user.type(screen.getByLabelText('密码'), password);
    await user.click(screen.getByRole('button', { name: '登录' }));
  }

  it('401 invalid credentials（hub 实际文案含空格）→「邮箱或密码错误」', async () => {
    const user = userEvent.setup();
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/auth/login') return { status: 401, body: { error: 'invalid credentials' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<App client={new ApiClient()} />);
    await submitLogin(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('邮箱或密码错误');
  });

  it('403 awaiting_approval →「账号待管理员启用后再登录」（PRD F1 待启用提示）', async () => {
    const user = userEvent.setup();
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/auth/login') return { status: 403, body: { error: 'awaiting_approval' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<App client={new ApiClient()} />);
    await submitLogin(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('账号待管理员启用后再登录');
  });

  it('403 account_disabled →「账号已被禁用」', async () => {
    const user = userEvent.setup();
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/auth/login') return { status: 403, body: { error: 'account_disabled' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<App client={new ApiClient()} />);
    await submitLogin(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('账号已被禁用');
  });

  it('429 rate_limited →「尝试过于频繁，请稍后再试」', async () => {
    const user = userEvent.setup();
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/auth/login') return { status: 429, body: { error: 'rate_limited' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<App client={new ApiClient()} />);
    await submitLogin(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('尝试过于频繁');
  });

  it('登录成功 → 存 token、跳看板、渲染用户邮箱', async () => {
    const user = userEvent.setup();
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/auth/login') {
        return { body: { token: 'tok-new-session', user: SHELL_USER } };
      }
      return shellRoutes()(call);
    });
    window.location.hash = '#/login';
    render(<App client={new ApiClient()} />);
    await submitLogin(user, 'a@b.co', 'correctpass1');
    await waitFor(() => expect(localStorage.getItem(TOKEN_KEY)).toBe('tok-new-session'));
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
    expect(await screen.findByTestId('task-T-1')).toBeInTheDocument();
  });

  it('注册成功（201 status=pending）→「待管理员启用」提示页', async () => {
    const user = userEvent.setup();
    window.location.hash = '#/register';
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/auth/register') {
        return { status: 201, body: { user: { id: 9, email: 'new@b.co', name: 'N', role: 'user', status: 'pending' } } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<App client={new ApiClient()} />);
    await user.type(screen.getByLabelText('昵称'), 'N');
    await user.type(screen.getByLabelText('邮箱'), 'new@b.co');
    await user.type(screen.getByLabelText('密码'), 'password123');
    await user.click(screen.getByRole('button', { name: '注册' }));
    expect(await screen.findByTestId('register-pending')).toHaveTextContent('账号待管理员启用');
  });

  it('注册 409 email_registered →「该邮箱已注册」', async () => {
    const user = userEvent.setup();
    window.location.hash = '#/register';
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/auth/register') return { status: 409, body: { error: 'email_registered' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<App client={new ApiClient()} />);
    await user.type(screen.getByLabelText('昵称'), 'N');
    await user.type(screen.getByLabelText('邮箱'), 'dup@b.co');
    await user.type(screen.getByLabelText('密码'), 'password123');
    await user.click(screen.getByRole('button', { name: '注册' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('该邮箱已注册');
  });
});