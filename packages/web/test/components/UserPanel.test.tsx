import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UserPanel } from '../../src/components/UserPanel';
import { ApiClient } from '../../src/api/client';
import { fakeApi, routeTable, type FakeHandler } from '../helpers/fakeApi';
import type { AuthUser } from '../../src/api/types';

const USER: AuthUser = { id: 7, email: 'a@b.co', name: 'Lichuang', role: 'admin' };

const OK_PASSWORD_ROUTE: FakeHandler = routeTable({ 'POST /api/auth/password': { status: 204 } });

function renderPanel(
  props: Partial<Parameters<typeof UserPanel>[0]> = {},
  routes: FakeHandler = OK_PASSWORD_ROUTE,
): { calls: ReturnType<typeof fakeApi>['calls']; onLogout: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn> } {
  const fa = fakeApi(routes);
  const onLogout = vi.fn();
  const onClose = vi.fn();
  render(<UserPanel user={USER} wsStatus="open" client={new ApiClient()} onLogout={onLogout} onClose={onClose} {...props} />);
  return { calls: fa.calls, onLogout, onClose };
}

async function fillForm(user: ReturnType<typeof userEvent.setup>, oldPwd: string, newPwd: string, confirmPwd: string): Promise<void> {
  // 改密表单默认收起（T-42）：先展开入口再填写
  await user.click(screen.getByTestId('password-toggle'));
  await user.type(screen.getByLabelText('当前密码'), oldPwd);
  await user.type(screen.getByLabelText('新密码'), newPwd);
  await user.type(screen.getByLabelText('确认新密码'), confirmPwd);
}

describe('UserPanel 用户面板', () => {
  it('展示用户基本信息与登录状态', () => {
    renderPanel();
    const dialog = screen.getByRole('dialog', { name: '用户面板' });
    expect(within(dialog).getByText('Lichuang')).toBeInTheDocument();
    expect(within(dialog).getByText('a@b.co')).toBeInTheDocument();
    expect(within(dialog).getByText('管理员')).toBeInTheDocument();
    expect(within(dialog).getByText('已登录')).toBeInTheDocument();
  });

  it('改密表单默认收起：面板打开仅见入口按钮，点击展开、再点收起（T-42 不再明晃晃常驻）', async () => {
    const user = userEvent.setup();
    renderPanel();
    expect(screen.queryByTestId('pwd-old')).toBeNull();
    expect(screen.queryByTestId('password-submit')).toBeNull();
    const toggle = screen.getByTestId('password-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(screen.getByTestId('pwd-old')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(screen.queryByTestId('pwd-old')).toBeNull();
    expect(screen.queryByTestId('password-submit')).toBeNull();
  });

  it('修改密码成功 → POST /api/auth/password（old/new 明文键）→ 成功后引导重新登录', async () => {
    const user = userEvent.setup();
    const { calls, onLogout } = renderPanel();
    await fillForm(user, 'old-pass-123', 'new-pass-456', 'new-pass-456');
    await user.click(screen.getByTestId('password-submit'));
    await waitFor(() => expect(screen.getByTestId('password-success')).toBeInTheDocument());
    const call = calls.find((c) => c.method === 'POST' && c.path === '/api/auth/password');
    expect(call?.body).toEqual({ old_password: 'old-pass-123', new_password: 'new-pass-456' });
    // 成功态隐藏表单，仅留重新登录入口（hub 改密后 bumpTokenVersion，旧会话必然失效）
    expect(screen.queryByTestId('password-submit')).toBeNull();
    await user.click(screen.getByTestId('password-relogin'));
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it('当前密码错误（403 invalid_credentials）→ 错误提示，不显示成功态', async () => {
    const user = userEvent.setup();
    renderPanel({}, routeTable({ 'POST /api/auth/password': { status: 403, body: { error: 'invalid_credentials' } } }));
    await fillForm(user, 'wrong-old-123', 'new-pass-456', 'new-pass-456');
    await user.click(screen.getByTestId('password-submit'));
    expect(await screen.findByTestId('password-error')).toHaveTextContent('当前密码错误');
    expect(screen.queryByTestId('password-success')).toBeNull();
    expect(screen.getByTestId('password-submit')).toBeInTheDocument();
  });

  it('新密码过短 / 两次不一致 → 前端拦截，不发请求', async () => {
    const user = userEvent.setup();
    const { calls } = renderPanel();
    await fillForm(user, 'old-pass-123', 'short', 'short');
    await user.click(screen.getByTestId('password-submit'));
    expect(await screen.findByTestId('password-error')).toHaveTextContent('新密码须为 10-128 字符');

    await user.clear(screen.getByLabelText('新密码'));
    await user.type(screen.getByLabelText('新密码'), 'new-pass-456');
    await user.click(screen.getByTestId('password-submit'));
    expect(screen.getByTestId('password-error')).toHaveTextContent('两次输入的新密码不一致');
    expect(calls.filter((c) => c.path === '/api/auth/password')).toHaveLength(0);
  });

  it('关闭按钮触发 onClose', async () => {
    const user = userEvent.setup();
    const { onClose } = renderPanel();
    await user.click(screen.getByTestId('user-panel-close'));
    expect(onClose).toHaveBeenCalledOnce();
  });
});