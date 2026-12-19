/**
 * 第三方验收：ApiClient 对抗测试
 * 覆盖 team-lead 验收清单第 1 项：token 注入 / 401 清除+事件 / login 401 不踢 / 错误 envelope 解析。
 * 契约对拍基准：packages/hub/src/routes/rest.ts + src/auth/routes.ts（错误形状 {error: code}）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, TOKEN_KEY, getStoredToken, setStoredToken } from '../../src/api/client';
import { tpFakeApi, type TpCall } from './tp-harness';

function client(): ApiClient {
  return new ApiClient();
}

describe('[TP] ApiClient token 注入', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('已存 token → 所有 REST 请求携带 Authorization: Bearer <token>', async () => {
    setStoredToken('tok-abc');
    const { calls } = tpFakeApi(() => ({ body: { projects: [] } }));
    await client().listProjects();
    expect(calls[0]?.headers.Authorization).toBe('Bearer tok-abc');
  });

  it('无 token → 不带 Authorization 头（匿名请求）', async () => {
    const { calls } = tpFakeApi(() => ({ body: { projects: [] } }));
    await client().listProjects();
    expect(calls[0]?.headers.Authorization).toBeUndefined();
  });

  it('附件下载 fetchArtifact 同样携带认证头（img/a 标签无法带头 → blob 取回）', async () => {
    setStoredToken('tok-dl');
    const { calls } = tpFakeApi(() => ({
      raw: new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
    }));
    const blob = await client().fetchArtifact(300);
    expect(blob).toBeInstanceOf(Blob);
    expect(calls[0]?.path).toBe('/api/artifacts/300');
    expect(calls[0]?.headers.Authorization).toBe('Bearer tok-dl');
  });

  it('GET 无 body → 不发 Content-Type；POST 有 body → application/json', async () => {
    const { calls } = tpFakeApi((call: TpCall) =>
      call.method === 'GET' ? { body: { projects: [] } } : { status: 201, body: { project: { id: 1 } } },
    );
    const c = client();
    await c.listProjects();
    await c.createProject({ name: 'p', repo_path: '/r', base_branch: 'main' }).catch(() => undefined);
    const get = calls.find((x) => x.method === 'GET');
    const post = calls.find((x) => x.method === 'POST');
    expect(get?.headers['Content-Type']).toBeUndefined();
    expect(post?.headers['Content-Type']).toBe('application/json');
  });
});

describe('[TP] ApiClient 401 会话处理', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('受保护端点 401 → 清除 token + 派发 taskrelay:unauthorized 事件（恰好一次）', async () => {
    setStoredToken('tok-expired');
    const spy = vi.fn();
    window.addEventListener('taskrelay:unauthorized', spy);
    tpFakeApi(() => ({ status: 401, body: { error: 'unauthorized' } }));
    await expect(client().listTasks()).rejects.toThrow(ApiError);
    expect(getStoredToken()).toBeNull();
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    window.removeEventListener('taskrelay:unauthorized', spy);
  });

  it('401 清会话后，后续请求不再携带 Authorization', async () => {
    setStoredToken('tok-gone');
    const { calls } = tpFakeApi(() => ({ status: 401, body: { error: 'unauthorized' } }));
    const c = client();
    await c.listTasks().catch(() => undefined);
    await c.listProjects().catch(() => undefined);
    expect(calls[1]?.headers.Authorization).toBeUndefined();
  });

  it('login 401（凭证错误）→ 不派发事件、不清除已存会话 token（登录页不被误踢）', async () => {
    setStoredToken('tok-existing-session');
    const spy = vi.fn();
    window.addEventListener('taskrelay:unauthorized', spy);
    // hub auth/routes.ts:91 实际文案为 'invalid credentials'（含空格，防枚举统一文案）
    tpFakeApi(() => ({ status: 401, body: { error: 'invalid credentials' } }));
    const err = await client().login('a@b.co', 'wrongpass1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('invalid credentials');
    expect((err as ApiError).status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
    expect(getStoredToken()).toBe('tok-existing-session');
    window.removeEventListener('taskrelay:unauthorized', spy);
  });

  it('register 409 email_registered → 非 401，不清会话不派事件', async () => {
    setStoredToken('tok-keep');
    const spy = vi.fn();
    window.addEventListener('taskrelay:unauthorized', spy);
    tpFakeApi(() => ({ status: 409, body: { error: 'email_registered' } }));
    await expect(client().register('dup@b.co', 'password123', 'D')).rejects.toThrow(ApiError);
    expect(spy).not.toHaveBeenCalled();
    expect(getStoredToken()).toBe('tok-keep');
    window.removeEventListener('taskrelay:unauthorized', spy);
  });

  it('业务 409 terminal_state（发消息）→ 会话保留（终止守卫不是认证失败）', async () => {
    setStoredToken('tok-keep');
    const spy = vi.fn();
    window.addEventListener('taskrelay:unauthorized', spy);
    tpFakeApi(() => ({ status: 409, body: { error: 'terminal_state' } }));
    const err = await client().postMessage('T-1', { content: 'x' }).catch((e: unknown) => e);
    expect((err as ApiError).code).toBe('terminal_state');
    expect(spy).not.toHaveBeenCalled();
    expect(getStoredToken()).toBe('tok-keep');
    window.removeEventListener('taskrelay:unauthorized', spy);
  });
});

describe('[TP] ApiClient 错误 envelope 解析（hub 统一 {error: code}）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('{error:"<code>"} → ApiError.code = 该 code，status = HTTP 状态', async () => {
    tpFakeApi(() => ({ status: 400, body: { error: 'invalid_request' } }));
    const err = await client().createProject({ name: '', repo_path: '', base_branch: '' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('invalid_request');
    expect((err as ApiError).status).toBe(400);
  });

  it('错误体缺失 error 字段 → code 以 status 字符串兜底', async () => {
    tpFakeApi(() => ({ status: 500, body: {} }));
    const err = await client().listProjects().catch((e: unknown) => e);
    expect((err as ApiError).code).toBe('500');
  });

  it('错误体非 JSON（网关 HTML 502 等）→ 不崩溃，code 以 status 兜底', async () => {
    tpFakeApi(() => ({
      raw: new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
    }));
    const err = await client().listProjects().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('502');
    expect((err as ApiError).status).toBe(502);
  });

  it('error 字段非字符串（异常形状）→ status 兜底，不产出 "undefined"/"[object Object]" code', async () => {
    tpFakeApi(() => ({ status: 500, body: { error: { nested: true } } }));
    const err = await client().listProjects().catch((e: unknown) => e);
    expect((err as ApiError).code).toBe('500');
  });

  it('204 无 body → resolve undefined（logout/deleteAgent）', async () => {
    tpFakeApi(() => ({ status: 204 }));
    await expect(client().logout()).resolves.toBeUndefined();
  });

  it('fetchArtifact 404 → ApiError（not_found），不派发 unauthorized', async () => {
    setStoredToken('tok-keep');
    const spy = vi.fn();
    window.addEventListener('taskrelay:unauthorized', spy);
    tpFakeApi(() => ({ status: 404, body: { error: 'not_found' } }));
    const err = await client().fetchArtifact(999).catch((e: unknown) => e);
    expect((err as ApiError).code).toBe('not_found');
    expect(spy).not.toHaveBeenCalled();
    window.removeEventListener('taskrelay:unauthorized', spy);
  });
});

describe('[TP] ApiClient 端点契约对拍（路径/方法与 hub rest.ts 一致）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('任务相关端点路径与 hub 实现一一对应', async () => {
    const { calls } = tpFakeApi((call) => {
      switch (`${call.method} ${call.path.split('?')[0]}`) {
        case 'GET /api/tasks':
          return { body: { tasks: [] } };
        case 'POST /api/tasks':
          return { status: 201, body: { task: { public_id: 'T-1' } } };
        case 'GET /api/tasks/T-1':
          return { body: { task: {}, messages: [], artifacts: [] } };
        case 'POST /api/tasks/T-1/cancel':
          return { body: { wasRunning: false } };
        case 'POST /api/tasks/T-1/requeue':
          return { body: { ok: true } };
        case 'POST /api/tasks/T-1/followup':
          return { status: 201, body: { task: { public_id: 'T-2' } } };
        case 'POST /api/tasks/T-1/messages':
          return { status: 201, body: { message: {} } };
        case 'GET /api/tasks/T-1/messages':
          return { body: { messages: [], last_id: null } };
        case 'GET /api/tasks/T-1/events':
          return { body: { events: [] } };
        case 'GET /api/artifacts':
          return { body: { artifacts: [] } };
        case 'POST /api/ws/ticket':
          return { body: { ticket: 'tk', expires_in: 30 } };
        default:
          return { status: 404, body: { error: 'not_found' } };
      }
    });
    const c = client();
    await c.listTasks();
    await c.createTask({ project_id: 1, title: 't' });
    await c.getTask('T-1');
    await c.cancelTask('T-1');
    await c.requeueTask('T-1');
    await c.followupTask('T-1');
    await c.postMessage('T-1', { content: 'x' });
    await c.listMessages('T-1', 5, 100);
    await c.listEvents('T-1', 7);
    await c.listArtifacts('T-1');
    await c.wsTicket();
    const paths = calls.map((x) => `${x.method} ${x.path}`);
    expect(paths).toContain('GET /api/tasks');
    expect(paths).toContain('POST /api/tasks');
    expect(paths).toContain('GET /api/tasks/T-1');
    expect(paths).toContain('POST /api/tasks/T-1/cancel');
    expect(paths).toContain('POST /api/tasks/T-1/requeue');
    expect(paths).toContain('POST /api/tasks/T-1/followup');
    expect(paths).toContain('POST /api/tasks/T-1/messages');
    expect(paths).toContain('GET /api/tasks/T-1/messages?after=5&limit=100');
    expect(paths).toContain('GET /api/tasks/T-1/events?after_seq=7');
    expect(paths).toContain('GET /api/artifacts?task_id=T-1');
    expect(paths).toContain('POST /api/ws/ticket');
  });

  it('createTask 仅发送提供的可选键（hub zod .strict() 拒多余键）；空串/undefined 被剔除', async () => {
    const { calls } = tpFakeApi(() => ({ status: 201, body: { task: { public_id: 'T-1' } } }));
    await client().createTask({
      project_id: 1,
      title: 't',
      description: undefined,
      priority: undefined,
      timeout_s: undefined,
      followup_of: 'T-1',
    });
    const body = calls[0]?.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['followup_of', 'project_id', 'title']);
  });

  it('publicId 经 encodeURIComponent（路径注入防护：T-1/ 不改变路由语义）', async () => {
    const { calls } = tpFakeApi(() => ({ status: 404, body: { error: 'not_found' } }));
    await client().getTask('T-1/../admin').catch(() => undefined);
    expect(calls[0]?.path).toBe('/api/tasks/T-1%2F..%2Fadmin');
  });
});