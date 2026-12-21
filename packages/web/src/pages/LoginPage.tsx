import { useState, type FormEvent, type ReactElement } from 'react';
import { ApiError } from '../api/client';
import { authErrorText, useAuth } from '../state/auth';
import { navigate } from '../router';
import { AuthShell } from '../components/AuthShell';

export function LoginPage(): ReactElement {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await login(email, password);
      navigate('#/board');
    } catch (err) {
      setError(authErrorText(err instanceof ApiError ? err.code : 'login_failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell>
      <h1>登录</h1>
      <p className="auth-sub">欢迎回来，登录后即可下发与追踪任务。</p>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <label htmlFor="login-email">邮箱</label>
        <input id="login-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <span className="field-hint">注册时使用的邮箱（注意区分大小写）</span>
        <label htmlFor="login-password">密码</label>
        <input id="login-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <span className="field-hint">账号登录密码；忘记密码请联系管理员重置</span>
        {error ? (
          <p role="alert" className="form-error">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={busy}>
          {busy ? '登录中…' : '登录'}
        </button>
      </form>
      <p className="auth-alt">
        还没有账号？<a href="#/register">注册</a>
      </p>
    </AuthShell>
  );
}