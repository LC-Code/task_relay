/**
 * 第三方验收测试独立 mock 基础设施。
 * 刻意不复用 test/helpers/（实现者自测基建）——避免继承实现方假设；
 * 数据 fixture 按 hub db 行完整列构造（与 packages/hub/src/db/types.ts 对齐）。
 * 本文件仅新增于 test/third-party/，不修改 src/ 与既有 test/。
 */
import { vi } from 'vitest';
import type { Agent, Artifact, Message, Project, Task } from '../../src/api/types';

export interface TpCall {
  method: string;
  url: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

export interface TpRouteResult {
  status?: number;
  body?: unknown;
  /** 二进制端点（附件下载）用原始 Response */
  raw?: Response;
}

export type TpHandler = (call: TpCall) => TpRouteResult | Promise<TpRouteResult>;

/** 安装全局 fetch mock：记录 {method,path,body,headers}，按 handler 路由 */
export function tpFakeApi(handler: TpHandler): { calls: TpCall[] } {
  const calls: TpCall[] = [];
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
    const call: TpCall = { method, url, path: url.replace(/^https?:\/\/[^/]+/, ''), body, headers };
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
  return { calls };
}

/** 按 `METHOD /path`（查询串剥离）路由；未命中 404 {error:'not_found'}（与 hub 一致） */
export function tpRouteTable(routes: Record<string, TpRouteResult | TpHandler>): TpHandler {
  return (call) => {
    const key = `${call.method} ${call.path.split('?')[0]}`;
    const entry = routes[key];
    if (!entry) return { status: 404, body: { error: 'not_found' } };
    if (typeof entry === 'function') return entry(call);
    return entry;
  };
}

/** WebSocket 替身：记录实例与 URL，可模拟 open/message/close */
export class TpMockWebSocket {
  static instances: TpMockWebSocket[] = [];
  static reset(): void {
    TpMockWebSocket.instances = [];
  }
  readonly OPEN = 1;
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {
    TpMockWebSocket.instances.push(this);
  }
  simulateOpen(): void {
    this.readyState = this.OPEN;
    this.onopen?.({});
  }
  simulateMessage(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  simulateClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  send(_data: string): void {
    /* 用户通道只收不发 */
  }
  close(): void {
    this.readyState = 3;
  }
}

export function tpInstallWebSocket(): void {
  TpMockWebSocket.reset();
  vi.stubGlobal('WebSocket', TpMockWebSocket);
}

export function tpLastSocket(): TpMockWebSocket {
  const list = TpMockWebSocket.instances;
  if (list.length === 0) throw new Error('no TpMockWebSocket instance created');
  return list[list.length - 1] as TpMockWebSocket;
}

/* ---------- 行 fixture（完整列，镜像 hub 下发形状） ---------- */

export function tpProject(over: Partial<Project> = {}): Project {
  return {
    id: 1,
    user_id: 1,
    name: 'proj-a',
    repo_path: '/srv/repos/a',
    base_branch: 'main',
    color: '#22c55e',
    description: null,
    created_at: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

export function tpAgent(over: Partial<Agent> = {}): Agent {
  return {
    id: 10,
    user_id: 1,
    project_id: 1,
    name: 'agent-one',
    description: null,
    location: 'host-a',
    executor_type: 'claude',
    key_mask: 'tr_abc…cdef',
    allowed_workdirs: '[]',
    max_concurrency: 1,
    status: 'online',
    last_seen_at: '2026-12-18T00:00:00.000Z',
    version: '0.1.0',
    done_count: 3,
    created_at: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

export function tpTask(over: Partial<Task> = {}): Task {
  return {
    id: 100,
    public_id: 'T-1',
    user_id: 1,
    project_id: 1,
    agent_id: null,
    schedule_id: null,
    followup_of: null,
    parent_source: null,
    kind: 'task',
    title: '示例任务',
    description: null,
    priority: 'medium',
    status: 'pending',
    timeout_s: null,
    max_budget_usd: null,
    auto_commit_push: 0,
    session_id: null,
    result_summary: null,
    error: null,
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
    num_turns: null,
    model_usage_json: null,
    diff_snapshot: null,
    commits_json: null,
    archived_at: null,
    starred_at: null,
    created_at: '2026-12-18T00:00:00.000Z',
    assigned_at: null,
    started_at: null,
    finished_at: null,
    ...over,
  };
}

export function tpMessage(over: Partial<Message> = {}): Message {
  return {
    id: 500,
    task_id: 100,
    author_type: 'agent',
    author_id: null,
    kind: 'comment',
    content: '你好',
    options_json: null,
    meta_json: null,
    created_at: '2026-12-18T00:00:00.000Z',
    ...over,
  };
}

export function tpQuestion(over: Partial<Message> = {}): Message {
  return tpMessage({
    id: 501,
    author_type: 'agent',
    kind: 'question',
    content: '选择哪个方案？',
    options_json: JSON.stringify(['方案A', '方案B']),
    ...over,
  });
}

export function tpArtifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: 300,
    task_id: 100,
    user_id: 1,
    filename: 'shot.png',
    title: null,
    kind: 'screenshot',
    mime_type: 'image/png',
    size: 2048,
    storage_path: 'artifacts/1/shot.png',
    sha256: 'a'.repeat(64),
    created_at: '2026-12-18T00:00:00.000Z',
    ...over,
  };
}

export function tpEventRow(seq: number, over: { type?: string; text?: string } = {}) {
  return {
    id: 900 + seq,
    task_id: 100,
    seq,
    type: over.type ?? 'text',
    payload: JSON.stringify({ text: over.text ?? `事件${seq}` }),
    created_at: '2026-12-18T00:00:00.000Z',
  };
}

/** 任务详情三件套路由（detail/events/agents/projects）+ 覆盖项 */
export function tpDetailRoutes(over: {
  task?: Partial<Task>;
  messages?: Message[];
  artifacts?: Artifact[];
  events?: unknown[];
  postMessages?: TpHandler;
}): TpHandler {
  const base = tpRouteTable({
    'GET /api/tasks/T-1': {
      body: {
        task: tpTask({ public_id: 'T-1', status: 'waiting_confirm', ...over.task }),
        messages: over.messages ?? [],
        artifacts: over.artifacts ?? [],
      },
    },
    'GET /api/tasks/T-1/events': { body: { events: over.events ?? [] } },
    'GET /api/agents': { body: { agents: [] } },
    'GET /api/projects': { body: { projects: [tpProject()] } },
  });
  return (call) => {
    if (call.method === 'POST' && call.path === '/api/tasks/T-1/messages' && over.postMessages) {
      return over.postMessages(call);
    }
    return base(call);
  };
}