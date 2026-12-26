import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { ApiClient, UNAUTHORIZED_EVENT, clearStoredToken, getStoredToken, setStoredToken } from '../api/client';
import { queryCacheClear } from '../cache/queryCache';
import type { AuthUser, RegisteredUser } from '../api/types';

export type AuthStatus = 'loading' | 'authed' | 'anon';

export interface AuthState {
  user: AuthUser | null;
  status: AuthStatus;
  client: ApiClient;
  login(email: string, password: string): Promise<void>;
  register(email: string, password: string, name: string): Promise<{ user: RegisteredUser }>;
  logout(): Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export interface AuthProviderProps {
  children: ReactNode;
  /** 测试注入；缺省为模块级单例 */
  client?: ApiClient;
}

let singletonClient: ApiClient | null = null;
function defaultClient(): ApiClient {
  singletonClient ??= new ApiClient();
  return singletonClient;
}

export function AuthProvider({ children, client }: AuthProviderProps): ReactElement {
  const api = useMemo(() => client ?? defaultClient(), [client]);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>(() => (getStoredToken() ? 'loading' : 'anon'));

  // 启动：有 token → /api/auth/me 校准会话（StrictMode 重挂载会重跑，幂等）
  useEffect(() => {
    if (!getStoredToken()) return;
    let cancelled = false;
    api
      .me()
      .then((u) => {
        if (cancelled) return;
        setUser(u);
        setStatus('authed');
      })
      .catch(() => {
        if (cancelled) return;
        // 401 已由 client 清除 token 并派发 unauthorized；其它错误同样回落到匿名
        setUser(null);
        setStatus('anon');
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  // 全局 401：任何已认证请求被拒 → 会话清空（App 据此跳登录）。
  // token 清除是双保险：client 401 路径已清，此处兜底手工派发/第三方触发。
  // 查询缓存同步全量清空（T-117）：会话已失效，防旧账号数据在新会话闪现。
  useEffect(() => {
    const onUnauthorized = (): void => {
      clearStoredToken();
      queryCacheClear();
      setUser(null);
      setStatus('anon');
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  const login = useCallback(
    async (email: string, password: string): Promise<void> => {
      const res = await api.login(email, password);
      setStoredToken(res.token);
      // 登录即清空查询缓存（T-117）：登出路径已清，此处兜底「token 过期→重新登录」
      // 等未经 logout 的换账号场景，杜绝跨账号数据残留
      queryCacheClear();
      setUser(res.user);
      setStatus('authed');
    },
    [api],
  );

  const register = useCallback(
    async (email: string, password: string, name: string): Promise<{ user: RegisteredUser }> => {
      return api.register(email, password, name);
    },
    [api],
  );

  const logout = useCallback(async (): Promise<void> => {
    try {
      await api.logout();
    } catch {
      /* 登出尽力而为：本地会话必须清除 */
    }
    clearStoredToken();
    // 查询缓存全量清空（T-117）：登出即销毁，下一账号登录不残留前一账号数据
    queryCacheClear();
    setUser(null);
    setStatus('anon');
  }, [api]);

  const value = useMemo<AuthState>(() => ({ user, status, client: api, login, register, logout }), [user, status, api, login, register, logout]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

/** 登录/注册错误 envelope → 用户文案（后端统一小写 code） */
export function authErrorText(code: string): string {
  switch (code) {
    case 'invalid credentials':
    case 'invalid_credentials':
      return '邮箱或密码错误';
    case 'awaiting_approval':
      return '账号待管理员启用后再登录';
    case 'account_disabled':
      return '账号已被禁用';
    case 'rate_limited':
      return '尝试过于频繁，请稍后再试';
    case 'email_registered':
      return '该邮箱已注册';
    case 'invalid_request':
      return '输入格式不正确';
    default:
      return code;
  }
}