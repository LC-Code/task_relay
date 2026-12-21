import { useState, type FormEvent, type ReactElement } from 'react';
import { ApiError } from '../api/client';
import { authErrorText, useAuth } from '../state/auth';
import { AuthShell } from '../components/AuthShell';

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 10;

/** 注册页：注册后账号 status=pending，提示「待管理员启用」（后端 register 不发放会话） */
export function RegisterPage(): ReactElement {
  const { register } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('请填写昵称');
      return;
    }
    if (!EMAIL_SHAPE.test(email)) {
      setError('邮箱格式不正确');
      return;
    }
    if (password.length < PASSWORD_MIN) {
      setError(`密码至少 ${PASSWORD_MIN} 位`);
      return;
    }
    setBusy(true);
    try {
      await register(email, password, name.trim());
      setPending(true);
    } catch (err) {
      setError(authErrorText(err instanceof ApiError ? err.code : 'register_failed'));
    } finally {
      setBusy(false);
    }
  };

  if (pending) {
    return (
      <AuthShell>
        <div data-testid="register-pending">
          <h1>注册成功</h1>
          <p className="auth-sub">账号待管理员启用，启用后即可登录。</p>
          <a href="#/login">返回登录</a>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <h1>注册</h1>
      <p className="auth-sub">创建账号后需管理员启用方可登录。</p>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <label htmlFor="reg-name">昵称</label>
        <input id="reg-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
        <span className="field-hint">系统中展示的名字（侧栏用户区与通知列表）</span>
        <label htmlFor="reg-email">邮箱</label>
        <input id="reg-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <span className="field-hint">登录账号（注意区分大小写）；注册后需管理员启用方可登录</span>
        <label htmlFor="reg-password">密码</label>
        <input id="reg-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <span className="field-hint">至少 10 位，建议包含大小写字母、数字与符号</span>
        {error ? (
          <p role="alert" className="form-error">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={busy}>
          {busy ? '注册中…' : '注册'}
        </button>
      </form>
      <p className="auth-alt">
        已有账号？<a href="#/login">返回登录</a>
      </p>
    </AuthShell>
  );
}