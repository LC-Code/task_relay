import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, TOKEN_KEY, clearStoredToken, getStoredToken, setStoredToken } from '../../src/api/client';
import { fakeApi, routeTable, type FakeCall } from '../helpers/fakeApi';
import { agent, project, schedule, task } from '../helpers/fixtures';

function makeClient(): ApiClient {
  return new ApiClient();
}

describe('ApiClient token 注入', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('REST 请求携带 Authorization: Bearer <token>', async () => {
    setStoredToken('tok-abc');
    const { calls } = fakeApi(() => ({ body: { projects: [] } }));
    await makeClient().listProjects();
    expect(calls[0]?.headers.Authorization).toBe('Bearer tok-abc');
  });

  it('无 token 时不携带 Authorization 头', async () => {
    const { calls } = fakeApi(() => ({ body: { projects: [] } }));
    await makeClient().listProjects();
    expect(calls[0]?.headers.Authorization).toBeUndefined();
  });

  it('token 存于 localStorage key=taskrelay_token', () => {
    setStoredToken('tok-xyz');
    expect(localStorage.getItem(TOKEN_KEY)).toBe('tok-xyz');
    expect(getStoredToken()).toBe('tok-xyz');
    clearStoredToken();
    expect(getStoredToken()).toBeNull();
  });
});

describe('ApiClient 响应解包与错误 envelope', () => {
  it('解包 {projects:[...]} envelope', async () => {
    const p = project();
    fakeApi(() => ({ body: { projects: [p] } }));
    await expect(makeClient().listProjects()).resolves.toEqual([p]);
  });

  it('非 2xx 抛 ApiError（status + code 来自 {error} envelope）', async () => {
    fakeApi(() => ({ status: 400, body: { error: 'invalid_request' } }));
    const err = await makeClient().createProject({ name: '', repo_path: '', base_branch: '' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).code).toBe('invalid_request');
  });

  it('错误 envelope 缺失 error 字段时用 status 兜底 code', async () => {
    fakeApi(() => ({ status: 500, body: {} }));
    const err = await makeClient().listProjects().catch((e: unknown) => e);
    expect((err as ApiError).code).toBe('500');
  });

  it('204 无 body 返回 undefined', async () => {
    fakeApi(() => ({ status: 204 }));
    await expect(makeClient().deleteAgent(1)).resolves.toBeUndefined();
  });
});

describe('ApiClient 401 处理', () => {
  it('已认证请求 401 → 清除 token 并派发 taskrelay:unauthorized 事件', async () => {
    setStoredToken('tok-expired');
    const spy = vi.fn();
    window.addEventListener('taskrelay:unauthorized', spy);
    fakeApi(() => ({ status: 401, body: { error: 'unauthorized' } }));
    await expect(makeClient().listTasks()).rejects.toThrow(ApiError);
    expect(getStoredToken()).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    window.removeEventListener('taskrelay:unauthorized', spy);
  });

  it('login 凭证错误 401 不派发 unauthorized（避免登录页被误踢）', async () => {
    const spy = vi.fn();
    window.addEventListener('taskrelay:unauthorized', spy);
    fakeApi(() => ({ status: 401, body: { error: 'invalid credentials' } }));
    await expect(makeClient().login('a@b.co', 'wrongpass1')).rejects.toThrow(ApiError);
    expect(spy).not.toHaveBeenCalled();
    window.removeEventListener('taskrelay:unauthorized', spy);
  });
});

describe('ApiClient 端点映射', () => {
  let calls: FakeCall[];
  beforeEach(() => {
    localStorage.clear();
    setStoredToken('tok');
  });

  it('login POST /api/auth/login {email,password} 并返回 {token,user}', async () => {
    ({ calls } = fakeApi((c) => (c.path === '/api/auth/login' ? { body: { token: 'jwt-token-value', user: { id: 1, email: 'a@b.co', name: 'A', role: 'user' } } } : { status: 404 })));
    const res = await makeClient().login('a@b.co', 'password1');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toEqual({ email: 'a@b.co', password: 'password1' });
    expect(res.token).toBe('jwt-token-value');
  });

  it('register POST /api/auth/register', async () => {
    ({ calls } = fakeApi(() => ({ status: 201, body: { user: { id: 2, email: 'n@b.co', name: 'N', role: 'user', status: 'pending' } } })));
    const res = await makeClient().register('n@b.co', 'password12', 'N');
    expect(calls[0]?.body).toEqual({ email: 'n@b.co', password: 'password12', name: 'N' });
    expect(res.user.status).toBe('pending');
  });

  it('me GET /api/auth/me 解包 {user}', async () => {
    fakeApi(() => ({ body: { user: { id: 1, email: 'a@b.co', name: 'A', role: 'admin' } } }));
    await expect(makeClient().me()).resolves.toMatchObject({ role: 'admin' });
  });

  it('wsTicket POST /api/ws/ticket → {ticket,expires_in}', async () => {
    ({ calls } = fakeApi(() => ({ body: { ticket: 'tk-1', expires_in: 30 } })));
    await expect(makeClient().wsTicket()).resolves.toEqual({ ticket: 'tk-1', expires_in: 30 });
    expect(calls[0]?.path).toBe('/api/ws/ticket');
  });

  it('createTask 仅发送提供的可选字段（后端 .strict() 拒绝多余键）', async () => {
    ({ calls } = fakeApi(() => ({ status: 201, body: { task: task() } })));
    await makeClient().createTask({ project_id: 1, title: 't' });
    expect(calls[0]?.body).toEqual({ project_id: 1, title: 't' });
  });

  it('createTask 完整字段透传（含 followup_of/auto_commit_push）', async () => {
    ({ calls } = fakeApi(() => ({ status: 201, body: { task: task() } })));
    await makeClient().createTask({
      project_id: 2,
      title: 't2',
      description: 'd',
      priority: 'high',
      auto_commit_push: true,
      followup_of: 'T-1',
    });
    expect(calls[0]?.body).toEqual({
      project_id: 2,
      title: 't2',
      description: 'd',
      priority: 'high',
      auto_commit_push: true,
      followup_of: 'T-1',
    });
  });

  it('getTask 返回 {task,messages,artifacts}', async () => {
    fakeApi(() => ({ body: { task: task(), messages: [], artifacts: [] } }));
    const d = await makeClient().getTask('T-1');
    expect(d.task.public_id).toBe('T-1');
  });

  it('postMessage 发送 {content,option?}，201 解包 {message}，answered 透传', async () => {
    ({ calls } = fakeApi((c) =>
      c.method === 'POST' ? { status: 201, body: { message: { id: 1, kind: 'comment', content: 'x', author_type: 'user' } } } : { status: 404 },
    ));
    const res = await (await makeClient().postMessage('T-1', { content: 'x' })) as { message?: unknown };
    expect(calls[0]?.body).toEqual({ content: 'x' });
    expect(res).toBeDefined();

    fakeApi(() => ({ body: { answered: true } }));
    await expect(makeClient().postMessage('T-1', { content: '方案A', option: '方案A' })).resolves.toEqual({ answered: true });
  });

  it('listEvents 带 after_seq 查询参数', async () => {
    ({ calls } = fakeApi(() => ({ body: { events: [] } })));
    await makeClient().listEvents('T-1', 7);
    expect(calls[0]?.path).toContain('/api/tasks/T-1/events?after_seq=7');
  });

  it('listMessages 带 after/limit 查询参数并解包 {messages,last_id}', async () => {
    ({ calls } = fakeApi(() => ({ body: { messages: [], last_id: 3 } })));
    const res = await makeClient().listMessages('T-1', 3, 20);
    expect(calls[0]?.path).toContain('after=3');
    expect(calls[0]?.path).toContain('limit=20');
    expect(res.last_id).toBe(3);
  });

  it('fetchArtifact 以认证头取二进制 Blob', async () => {
    const { calls: c2 } = fakeApi(() => ({
      raw: new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
    }));
    const blob = await makeClient().fetchArtifact(300);
    expect(blob).toBeInstanceOf(Blob);
    expect(c2[0]?.headers.Authorization).toBe('Bearer tok');
    expect(c2[0]?.path).toBe('/api/artifacts/300');
  });

  it('schedules CRUD 映射（POST/PUT/DELETE）', async () => {
    const s = schedule();
    ({ calls } = fakeApi((c) => {
      if (c.method === 'POST') return { status: 201, body: { schedule: s } };
      if (c.method === 'PUT') return { body: { schedule: { ...s, enabled: 0 } } };
      if (c.method === 'DELETE') return { status: 204 };
      return { body: { schedules: [s] } };
    }));
    const client = makeClient();
    await expect(client.createSchedule({ name: 'n', cron: '0 2 * * *', timezone: 'Asia/Shanghai', prompt_template: 'p', project_id: 1 })).resolves.toMatchObject({ id: 20 });
    await expect(client.updateSchedule(20, { enabled: false })).resolves.toMatchObject({ enabled: 0 });
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ enabled: false });
    await expect(client.deleteSchedule(20)).resolves.toBeUndefined();
  });

  it('agents create 返回 {agent,token}；list 解包数组', async () => {
    ({ calls } = fakeApi((c) =>
      c.method === 'POST' ? { status: 201, body: { agent: agent(), token: 'tr_secret' } } : { body: { agents: [agent()] } },
    ));
    const client = makeClient();
    const created = await client.createAgent({ name: 'agent-one', project_id: 1 });
    expect(created.token).toBe('tr_secret');
    await expect(client.listAgents()).resolves.toHaveLength(1);
  });

  it('admin 端点映射（approve/role/reset-password/audit-logs）', async () => {
    ({ calls } = fakeApi((c) => {
      if (c.path.endsWith('/approve')) return { body: { user: { id: 2, status: 'active' } } };
      if (c.path.endsWith('/role')) return { body: { user: { id: 2, role: 'admin' } } };
      if (c.path.endsWith('/reset-password')) return { status: 204 };
      return { body: { logs: [] } };
    }));
    const client = makeClient();
    await client.approveUser(2, 'active');
    expect(calls.find((c) => c.path.endsWith('/approve'))?.body).toEqual({ status: 'active' });
    await client.setUserRole(2, 'admin');
    expect(calls.find((c) => c.path.endsWith('/role'))?.body).toEqual({ role: 'admin' });
    await client.resetUserPassword(2, 'newpassword1');
    expect(calls.find((c) => c.path.endsWith('/reset-password'))?.body).toEqual({ password: 'newpassword1' });
    await expect(client.listAuditLogs()).resolves.toEqual([]);
  });

  it('cancel/requeue/followup 映射', async () => {
    ({ calls } = fakeApi((c) => {
      if (c.path.endsWith('/cancel')) return { body: { wasRunning: true } };
      if (c.path.endsWith('/requeue')) return { body: { ok: true } };
      if (c.path.endsWith('/followup')) return { status: 201, body: { task: task({ public_id: 'T-2' }) } };
      return routeTable({})(c);
    }));
    const client = makeClient();
    await expect(client.cancelTask('T-1')).resolves.toEqual({ wasRunning: true });
    await expect(client.requeueTask('T-1')).resolves.toEqual({ ok: true });
    const t = await client.followupTask('T-1', { title: '接续' });
    expect(t.public_id).toBe('T-2');
    expect(calls.find((c) => c.path.endsWith('/followup'))?.body).toEqual({ title: '接续' });
  });
});

describe('ApiClient 错误路径', () => {
  beforeEach(() => {
    localStorage.clear();
    setStoredToken('tok');
  });

  it('fetchArtifact 404 → ApiError（不触发会话清除）', async () => {
    const spy = vi.fn();
    window.addEventListener('taskrelay:unauthorized', spy);
    fakeApi(() => ({ status: 404, body: { error: 'not_found' } }));
    const err = await makeClient().fetchArtifact(999).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
    expect(getStoredToken()).toBe('tok');
    window.removeEventListener('taskrelay:unauthorized', spy);
  });

  it('错误体非 JSON → code 用 status 兜底', async () => {
    fakeApi(() => ({ raw: new Response('bad gateway', { status: 502, headers: { 'Content-Type': 'text/plain' } }) }));
    const err = await makeClient().listProjects().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('502');
  });

  it('GET 无 body → 不带 Content-Type 头', async () => {
    const { calls } = fakeApi(() => ({ body: { projects: [] } }));
    await makeClient().listProjects();
    expect(calls[0]?.headers['Content-Type']).toBeUndefined();
  });
});
describe('ApiClient 任务归档', () => {
  it('listTasks({archived:true}) → GET /api/tasks?archived=true', async () => {
    const { calls } = fakeApi(() => ({ body: { tasks: [] } }));
    await makeClient().listTasks({ archived: true });
    expect(calls[0]?.path).toBe('/api/tasks?archived=true');
  });

  it('listTasks() 缺省不带查询参数（看板默认排除归档任务）', async () => {
    const { calls } = fakeApi(() => ({ body: { tasks: [] } }));
    await makeClient().listTasks();
    expect(calls[0]?.path).toBe('/api/tasks');
  });

  it('archiveTask/unarchiveTask → POST /archive|/unarchive 并解包 {task}', async () => {
    const t = task({ public_id: 'T-9', status: 'done' });
    const { calls } = fakeApi(() => ({ body: { task: t } }));
    await expect(makeClient().archiveTask('T-9')).resolves.toEqual(t);
    await expect(makeClient().unarchiveTask('T-9')).resolves.toEqual(t);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /api/tasks/T-9/archive', 'POST /api/tasks/T-9/unarchive']);
  });
});
