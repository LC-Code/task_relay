import { vi } from 'vitest';

export interface FakeCall {
  method: string;
  url: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

export interface FakeRouteResult {
  status?: number;
  body?: unknown;
  /** 返回原始 Response（blob/二进制端点用） */
  raw?: Response;
}

export type FakeHandler = (call: FakeCall) => FakeRouteResult | Promise<FakeRouteResult>;

/**
 * 安装全局 fetch mock：记录调用（method/url/body/headers），按 handler 路由响应。
 * 默认 200 + JSON body；raw 优先（附件下载等二进制）。
 */
export function fakeApi(handler: FakeHandler): { calls: FakeCall[]; fetchMock: ReturnType<typeof vi.fn> } {
  const calls: FakeCall[] = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: FakeCall = { method, url, path: url.replace(/^https?:\/\/[^/]+/, ''), body, headers };
    calls.push(call);
    const res = await handler(call);
    if (res.raw) return res.raw;
    const status = res.status ?? 200;
    return new Response(res.body === undefined ? null : JSON.stringify(res.body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

/** 按 `METHOD /path` 键路由的简化 handler 构造器（path 可含查询串前缀匹配） */
export function routeTable(routes: Record<string, FakeRouteResult | FakeHandler>): FakeHandler {
  return (call) => {
    const key = `${call.method} ${call.path.split('?')[0]}`;
    const entry = routes[key] ?? routes[`${call.method} *`];
    if (!entry) return { status: 404, body: { error: 'not_found' } };
    if (typeof entry === 'function') return entry(call);
    return entry;
  };
}