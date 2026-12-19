import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
// waitFor 用于 act 环境外的状态刷新断言
import { AuthProvider, useAuth } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, routeTable } from '../helpers/fakeApi';

function Probe(): string {
  const { status, user } = useAuth();
  return `${status}:${user?.email ?? 'none'}`;
}

function renderProbe(client?: ApiClient) {
  return render(
    <AuthProvider client={client}>
      <Probe />
    </AuthProvider>,
  );
}

describe('AuthProvider', () => {
  it('无 token → anon', () => {
    fakeApi(routeTable({}));
    renderProbe();
    expect(screen.getByText('anon:none')).toBeInTheDocument();
  });

  it('有 token → 调 /api/auth/me → authed', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    fakeApi(routeTable({ 'GET /api/auth/me': { body: { user: { id: 1, email: 'a@b.co', name: 'A', role: 'user' } } } }));
    renderProbe();
    await waitFor(() => expect(screen.getByText('authed:a@b.co')).toBeInTheDocument());
  });

  it('me 401 → token 清除、anon', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-bad');
    fakeApi(routeTable({ 'GET /api/auth/me': { status: 401, body: { error: 'unauthorized' } } }));
    renderProbe();
    await waitFor(() => expect(screen.getByText('anon:none')).toBeInTheDocument());
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it('login 成功 → 存 token + authed', async () => {
    fakeApi(
      routeTable({
        'POST /api/auth/login': { body: { token: 'jwt-x', user: { id: 1, email: 'a@b.co', name: 'A', role: 'user' } } },
      }),
    );
    const client = new ApiClient();
    let auth!: ReturnType<typeof useAuth>;
    function Capture(): null {
      auth = useAuth();
      return null;
    }
    render(
      <AuthProvider client={client}>
        <Capture />
      </AuthProvider>,
    );
    await auth.login('a@b.co', 'password1');
    expect(localStorage.getItem(TOKEN_KEY)).toBe('jwt-x');
    await waitFor(() => expect(auth.user?.email).toBe('a@b.co'));
    await waitFor(() => expect(auth.status).toBe('authed'));
  });

  it('logout → 调 /api/auth/logout 并清空会话', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    const { calls } = fakeApi(
      routeTable({
        'GET /api/auth/me': { body: { user: { id: 1, email: 'a@b.co', name: 'A', role: 'user' } } },
        'POST /api/auth/logout': { status: 204 },
      }),
    );
    let auth!: ReturnType<typeof useAuth>;
    function Capture(): null {
      auth = useAuth();
      return null;
    }
    render(
      <AuthProvider client={new ApiClient()}>
        <Capture />
      </AuthProvider>,
    );
    await waitFor(() => expect(auth.status).toBe('authed'));
    await auth.logout();
    expect(calls.some((c) => c.path === '/api/auth/logout')).toBe(true);
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    await waitFor(() => expect(auth.user).toBeNull());
  });

  it('收到 taskrelay:unauthorized 事件 → 会话清空', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    fakeApi(routeTable({ 'GET /api/auth/me': { body: { user: { id: 1, email: 'a@b.co', name: 'A', role: 'user' } } } }));
    renderProbe();
    await waitFor(() => expect(screen.getByText('authed:a@b.co')).toBeInTheDocument());
    window.dispatchEvent(new CustomEvent('taskrelay:unauthorized'));
    await waitFor(() => expect(screen.getByText('anon:none')).toBeInTheDocument());
  });

  it('register 透传并返回 pending 用户', async () => {
    const { calls } = fakeApi(
      routeTable({
        'POST /api/auth/register': { status: 201, body: { user: { id: 3, email: 'n@b.co', name: 'N', role: 'user', status: 'pending' } } },
      }),
    );
    let auth!: ReturnType<typeof useAuth>;
    function Capture(): null {
      auth = useAuth();
      return null;
    }
    render(
      <AuthProvider client={new ApiClient()}>
        <Capture />
      </AuthProvider>,
    );
    const res = await auth.register('n@b.co', 'password12', 'N');
    expect(res.user.status).toBe('pending');
    expect(calls[0]?.body).toEqual({ email: 'n@b.co', password: 'password12', name: 'N' });
  });

  it('logout API 失败（500）→ 仍清除本地会话', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok');
    fakeApi(
      routeTable({
        'GET /api/auth/me': { body: { user: { id: 1, email: 'a@b.co', name: 'A', role: 'user' } } },
        'POST /api/auth/logout': { status: 500, body: { error: 'internal_error' } },
      }),
    );
    let auth!: ReturnType<typeof useAuth>;
    function Capture(): null {
      auth = useAuth();
      return null;
    }
    render(
      <AuthProvider client={new ApiClient()}>
        <Capture />
      </AuthProvider>,
    );
    await waitFor(() => expect(auth.status).toBe('authed'));
    await auth.logout();
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    await waitFor(() => expect(auth.user).toBeNull());
  });
});