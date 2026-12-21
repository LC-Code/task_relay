import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AdminPage } from '../../src/pages/AdminPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeHandler } from '../helpers/fakeApi';
import { auditLog } from '../helpers/fixtures';

const pendingUser = { id: 2, email: 'pend@b.co', name: 'P', role: 'user' as const, status: 'pending' as const };

function adminRoutes(over: { users?: FakeHandler | { status?: number; body?: unknown } } = {}): FakeHandler {
  const base = routeTable({
    'GET /api/audit-logs': { body: { logs: [auditLog({ action: 'login', target: '1' })] } },
    'GET /api/users': { body: { users: [pendingUser] } },
    'POST /api/users/2/approve': { body: { user: { id: 2, status: 'active' } } },
    'POST /api/users/2/role': { body: { user: { id: 2, role: 'admin' } } },
    'POST /api/users/2/reset-password': { status: 204 },
  });
  return (call) => {
    if (call.method === 'GET' && call.path === '/api/users') {
      if (typeof over.users === 'function') return over.users(call);
      return over.users ?? base(call);
    }
    return base(call);
  };
}

function renderAdmin(routes: FakeHandler) {
  fakeApi(routes);
  return render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <AdminPage />
      </AuthProvider>
    </SocketProvider>,
  );
}

describe('AdminPage', () => {
  it('用户审批列表：pending 用户行 + approve/disable/role/reset-password 操作', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(adminRoutes());
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AdminPage />
        </AuthProvider>
      </SocketProvider>,
    );
    const row = await screen.findByTestId('user-row-2');
    expect(row).toHaveTextContent('pend@b.co');
    expect(row).toHaveTextContent('待启用');

    await user.click(within(row).getByTestId('user-approve-2'));
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/api/users/2/approve');
      expect(c?.body).toEqual({ status: 'active' });
    });

    await user.click(within(row).getByTestId('user-disable-2'));
    await waitFor(() => {
      const c = calls.find((x) => x.path.endsWith('/approve') && (x.body as { status?: string })?.status === 'disabled');
      expect(c).toBeDefined();
    });

    await user.click(within(row).getByTestId('user-role-2'));
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/api/users/2/role');
      expect(c?.body).toEqual({ role: 'admin' });
    });

    // T-42：重置密码收进对话框——行内按钮打开，对话框内填写并提交
    await user.click(within(row).getByTestId('user-resetpw-2'));
    const dialog = await screen.findByRole('dialog', { name: '重置密码' });
    await user.type(within(dialog).getByTestId('resetpw-input'), 'newpassword1');
    await user.click(within(dialog).getByTestId('resetpw-submit'));
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/api/users/2/reset-password');
      expect(c?.body).toEqual({ password: 'newpassword1' });
    });
    // 成功后对话框关闭，输入不残留
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '重置密码' })).toBeNull());
  });

  it('重置密码输入默认隐藏：行内无密码框，点击按钮弹出对话框，取消可关闭（T-42）', async () => {
    const user = userEvent.setup();
    fakeApi(adminRoutes());
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AdminPage />
        </AuthProvider>
      </SocketProvider>,
    );
    const row = await screen.findByTestId('user-row-2');
    expect(row.querySelector('input[type="password"]')).toBeNull();
    await user.click(within(row).getByTestId('user-resetpw-2'));
    const dialog = await screen.findByRole('dialog', { name: '重置密码' });
    expect(within(dialog).getByTestId('resetpw-input')).toBeInTheDocument();
    await user.click(within(dialog).getByTestId('resetpw-cancel'));
    expect(screen.queryByRole('dialog', { name: '重置密码' })).toBeNull();
  });

  it('GET /api/users 404（后端接口缺失）→ 优雅降级提示，不崩溃；审计日志仍渲染', async () => {
    renderAdmin(adminRoutes({ users: { status: 404, body: { error: 'not_found' } } }));
    await waitFor(() => expect(screen.getByTestId('users-unavailable')).toBeInTheDocument());
    const table = await screen.findByTestId('audit-table');
    expect(table).toHaveTextContent('login');
  });

  it('审计日志渲染 action/target/ts', async () => {
    renderAdmin(adminRoutes());
    const table = await screen.findByTestId('audit-table');
    const row = within(table).getByTestId('audit-row-0');
    expect(row).toHaveTextContent('login');
    expect(row).toHaveTextContent('127.0.0.1');
  });

  it('重置密码少于 10 位 → 错误提示且不发请求', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(adminRoutes());
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AdminPage />
        </AuthProvider>
      </SocketProvider>,
    );
    const row = await screen.findByTestId('user-row-2');
    await user.click(within(row).getByTestId('user-resetpw-2'));
    const dialog = await screen.findByRole('dialog', { name: '重置密码' });
    await user.type(within(dialog).getByTestId('resetpw-input'), 'short');
    await user.click(within(dialog).getByTestId('resetpw-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('10'));
    expect(calls.some((c) => c.path.includes('reset-password'))).toBe(false);
    // 校验失败对话框保持打开，便于修正
    expect(screen.getByRole('dialog', { name: '重置密码' })).toBeInTheDocument();
  });

  it('审批动作失败（403）→ actionError 横幅', async () => {
    const user = userEvent.setup();
    fakeApi((call) => {
      if (call.path === '/api/users') return { body: { users: [pendingUser] } };
      if (call.path.endsWith('/approve')) return { status: 403, body: { error: 'forbidden' } };
      if (call.path.startsWith('/api/audit-logs')) return { body: { logs: [] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AdminPage />
        </AuthProvider>
      </SocketProvider>,
    );
    const row = await screen.findByTestId('user-row-2');
    await user.click(within(row).getByTestId('user-approve-2'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('forbidden'));
  });

  it('审计日志加载失败 → 错误横幅', async () => {
    fakeApi((call) => {
      if (call.path === '/api/users') return { body: { users: [] } };
      if (call.path.startsWith('/api/audit-logs')) return { status: 500, body: { error: 'internal_error' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AdminPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('admin-page')).toHaveTextContent('审计日志加载失败'));
  });

  it('用户/审计表格单元格携带 data-label（移动端卡片化布局的字段名来源）', async () => {
    renderAdmin(adminRoutes());
    const userRow = await screen.findByTestId('user-row-2');
    expect(Array.from(userRow.querySelectorAll('td'), (td) => td.getAttribute('data-label'))).toEqual([
      'ID',
      '邮箱',
      '昵称',
      '角色',
      '状态',
      null,
    ]);
    const auditRow = await screen.findByTestId('audit-row-0');
    expect(Array.from(auditRow.querySelectorAll('td'), (td) => td.getAttribute('data-label'))).toEqual([
      '时间',
      'Actor',
      '动作',
      '目标',
      'IP',
    ]);
  });

});