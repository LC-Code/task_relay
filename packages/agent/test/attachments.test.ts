import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadChatImages, downloadTaskImages, safeFilename } from '../src/attachments.js';
import { AttachmentCache } from '../src/attach-cache.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
let dir: string;

afterEach(() => {
  vi.unstubAllGlobals();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function mkDir(): string {
  dir = mkdtempSync(join(tmpdir(), 'tr-att-'));
  return join(dir, 'inputs', 'T-9');
}

function fakeFetch(routes: Record<number, { status?: number; body?: Buffer }>): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const id = Number(url.split('/').pop());
    const route = routes[id];
    if (!route) return new Response(null, { status: 404 });
    return new Response(route.body ? new Uint8Array(route.body) : null, { status: route.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

describe('safeFilename', () => {
  it('basename + 控制字符剥离；空回落 image', () => {
    expect(safeFilename('../../etc/passwd.png')).toBe('passwd.png');
    expect(safeFilename('win\\path\\a b.png')).toBe('a b.png');
    expect(safeFilename('x\u0000y.png')).toBe('xy.png');
    expect(safeFilename('')).toBe('image');
    expect(safeFilename('..')).toBe('image');
  });
});

describe('downloadTaskImages', () => {
  it('全部成功 → paths 落盘且字节一致；URL 带 agent key 头', async () => {
    const dest = mkDir();
    const { fetchFn, calls } = fakeFetch({ 1: { body: PNG }, 2: { body: Buffer.from('second') } });
    const res = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn },
      { taskId: 'T-9', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }, { id: 2, filename: '../b.txt', mime_type: 'image/png', size: 6 }], destDir: dest },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.paths).toEqual([join(dest, 'a.png'), join(dest, 'b.txt')]); // 文件名净化
    expect(readFileSync(res.paths[0]!)).toEqual(PNG);
    expect(calls).toEqual(['http://hub:8080/api/agent/artifacts/1', 'http://hub:8080/api/agent/artifacts/2']);
    const init = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)['x-agent-key']).toBe('Bearer tok');
  });

  it('任一失败（http 错误码）→ ok:false 且 code 透传；网络异常 → network 错误码', async () => {
    const dest = mkDir();
    const { fetchFn } = fakeFetch({ 1: { status: 403 } });
    const res = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn },
      { taskId: 'T-9', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: dest },
    );
    expect(res).toEqual({ ok: false, code: 'http_403' });

    const boom = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const res2 = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: boom },
      { taskId: 'T-9', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res2).toEqual({ ok: false, code: 'ECONNREFUSED' });
  });

  it('空附件列表 → ok:true 空路径（目录已建）', async () => {
    const dest = mkDir();
    const res = await downloadTaskImages({ hubHttpBase: 'http://hub:8080', agentToken: 't' }, { taskId: 'T-9', attachments: [], destDir: dest });
    expect(res).toEqual({ ok: true, paths: [] });
    expect(existsSync(dest)).toBe(true);
  });
});

describe('downloadChatImages（聊天图片通道：GET /api/agent/uploads/:id）', () => {
  it('成功 → paths 落盘字节一致；URL 走 uploads 端点且带 agent key 头', async () => {
    const dest = mkDir();
    const { fetchFn, calls } = fakeFetch({ 5: { body: PNG }, 6: { body: Buffer.from('second') } });
    const res = await downloadChatImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn },
      { images: [{ id: 5, filename: 'a.png', mime_type: 'image/png', size: 4 }, { id: 6, filename: '..\\b.txt', mime_type: 'image/png', size: 6 }], destDir: dest },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.paths).toEqual([join(dest, 'a.png'), join(dest, 'b.txt')]); // 文件名净化（win 分隔亦剥）
    expect(readFileSync(res.paths[0]!)).toEqual(PNG);
    expect(calls).toEqual(['http://hub:8080/api/agent/uploads/5', 'http://hub:8080/api/agent/uploads/6']);
    const init = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)['x-agent-key']).toBe('Bearer tok');
  });

  it('失败语义与任务通道一致：http 错误码透传；网络异常 → 错误消息', async () => {
    const { fetchFn } = fakeFetch({ 5: { status: 404 } });
    const res = await downloadChatImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn },
      { images: [{ id: 5, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res).toEqual({ ok: false, code: 'http_404' });

    const boom = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const res2 = await downloadChatImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: boom },
      { images: [{ id: 5, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res2).toEqual({ ok: false, code: 'ECONNREFUSED' });
  });
});
/* ---------- T-113 下载重试（429/5xx/网络错有界退避；404/403 即失败） ---------- */

/** 按调用序返回响应/抛错的 fetch 替身（记录调用数与 sleep 采样） */
function sequenceFetch(steps: Array<{ status?: number; body?: Buffer; retryAfter?: string; throwMsg?: string }>): { fetchFn: typeof fetch; calls: string[]; slept: number[] } {
  const calls: string[] = [];
  const slept: number[] = [];
  let i = 0;
  const fetchFn = vi.fn(async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const step = steps[Math.min(i, steps.length - 1)]!;
    i += 1;
    if (step.throwMsg) throw new Error(step.throwMsg);
    const headers: Record<string, string> = step.retryAfter ? { 'retry-after': step.retryAfter } : {};
    return new Response(step.body ? new Uint8Array(step.body) : null, { status: step.status ?? 200, headers });
  }) as unknown as typeof fetch;
  return { fetchFn, calls, slept };
}

const noSleep = async (): Promise<void> => {};
const sleepSpy = (sink: number[]): ((ms: number) => Promise<void>) => async (ms: number) => {
  sink.push(ms);
};

describe('downloadTaskImages 重试（T-113）', () => {
  it('429 两次后 200 → 成功；退避间隔采样符合指数退避', async () => {
    const { fetchFn, calls } = sequenceFetch([{ status: 429 }, { status: 429 }, { body: PNG }]);
    const slept: number[] = [];
    const res = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn, sleep: sleepSpy(slept) },
      { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(slept).toEqual([500, 1000]); // base*2^0、base*2^1
  });

  it('Retry-After 优先于指数退避', async () => {
    const { fetchFn } = sequenceFetch([{ status: 429, retryAfter: '2' }, { body: PNG }]);
    const slept: number[] = [];
    const res = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn, sleep: sleepSpy(slept) },
      { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res.ok).toBe(true);
    expect(slept).toEqual([2000]);
  });

  it('重试耗尽（4 次仍 429）→ 失败码 http_429（语义不变）', async () => {
    const { fetchFn, calls } = sequenceFetch([{ status: 429 }]);
    const res = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn, sleep: noSleep },
      { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res).toEqual({ ok: false, code: 'http_429' });
    expect(calls).toHaveLength(4); // 有界：首试 + 3 重试
  });

  it('5xx 重试；404/403 即失败不重试', async () => {
    const seq5 = sequenceFetch([{ status: 503 }, { body: PNG }]);
    const res5 = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: seq5.fetchFn, sleep: noSleep },
      { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res5.ok).toBe(true);
    expect(seq5.calls).toHaveLength(2);

    const seq403 = sequenceFetch([{ status: 403 }]);
    const res403 = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: seq403.fetchFn, sleep: noSleep },
      { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res403).toEqual({ ok: false, code: 'http_403' });
    expect(seq403.calls).toHaveLength(1);
  });

  it('网络错重试后成功；持续网络错耗尽 → 错误消息码', async () => {
    const seq = sequenceFetch([{ throwMsg: 'ECONNRESET' }, { body: PNG }]);
    const res = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: seq.fetchFn, sleep: noSleep },
      { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res.ok).toBe(true);

    const dead = sequenceFetch([{ throwMsg: 'EHOSTUNREACH' }]);
    const res2 = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: dead.fetchFn, sleep: noSleep },
      { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res2).toEqual({ ok: false, code: 'EHOSTUNREACH' });
    expect(dead.calls).toHaveLength(4);
  });
});

/* ---------- T-113 缓存优先：命中直拷免回源、未命中回源回写、通道消歧 ---------- */

describe('downloadTaskImages 缓存（T-113）', () => {
  it('缓存命中 → 不发请求；destDir 字节一致', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'tr-att-hit-'));
    try {
      const cache = new AttachmentCache({ root: cacheRoot, maxBytes: 1024 * 1024 });
      await cache.put('artifacts', 1, 'a.png', PNG);
      const { fetchFn, calls } = sequenceFetch([{ status: 500 }]); // 若回源必失败——证明未发请求
      const res = await downloadTaskImages(
        { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn, cache, sleep: noSleep },
        { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
      );
      expect(res.ok).toBe(true);
      expect(calls).toHaveLength(0);
      if (!res.ok) return;
      expect(readFileSync(res.paths[0]!)).toEqual(PNG);
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it('未命中 → 回源并回写缓存（二次下载命中免请求）', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'tr-att-miss-'));
    try {
      const cache = new AttachmentCache({ root: cacheRoot, maxBytes: 1024 * 1024 });
      const dest = mkDir();
      const att = [{ id: 9, filename: 'x.png', mime_type: 'image/png', size: 4 }];
      const first = sequenceFetch([{ body: PNG }]);
      const res1 = await downloadTaskImages(
        { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: first.fetchFn, cache, sleep: noSleep },
        { taskId: 'T-1', attachments: att, destDir: dest },
      );
      expect(res1.ok).toBe(true);
      expect(await cache.get('artifacts', 9, 'x.png')).not.toBeNull(); // 回写命中
      const second = sequenceFetch([{ status: 500 }]);
      const res2 = await downloadTaskImages(
        { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: second.fetchFn, cache, sleep: noSleep },
        { taskId: 'T-1', attachments: att, destDir: mkDir() },
      );
      expect(res2.ok).toBe(true);
      expect(second.calls).toHaveLength(0); // 二次命中免回源
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it('通道消歧：task(artifacts) 与 chat(uploads) 同 id 不串缓存', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'tr-att-chan-'));
    try {
      const cache = new AttachmentCache({ root: cacheRoot, maxBytes: 1024 * 1024 });
      const tRes = await downloadTaskImages(
        { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: sequenceFetch([{ body: PNG }]).fetchFn, cache, sleep: noSleep },
        { taskId: 'T-1', attachments: [{ id: 3, filename: 't.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
      );
      expect(tRes.ok).toBe(true);
      // 聊天通道同 id 3：缓存未命中（通道前缀消歧）→ 必须回源
      const chatFetch = sequenceFetch([{ body: Buffer.from('chat-bytes') }]);
      const cRes = await downloadChatImages(
        { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn: chatFetch.fetchFn, cache, sleep: noSleep },
        { images: [{ id: 3, filename: 'c.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
      );
      expect(cRes.ok).toBe(true);
      expect(chatFetch.calls).toHaveLength(1);
      expect(readFileSync((await cache.get('uploads', 3, 'c.png'))!)).toEqual(Buffer.from('chat-bytes'));
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });
});

describe('downloadTaskImages 缓存竞态回落（T-113 审查修复）', () => {
  it('命中路径 copyFile 失败（entry 被并发清除）→ 回落回源成功，不整体失败', async () => {
    const bogus = { get: async (): Promise<string | null> => '/nonexistent/entry.png', put: async (): Promise<void> => undefined } as unknown as AttachmentCache;
    const { fetchFn, calls } = sequenceFetch([{ body: PNG }]);
    const res = await downloadTaskImages(
      { hubHttpBase: 'http://hub:8080', agentToken: 'tok', fetchFn, cache: bogus, sleep: noSleep },
      { taskId: 'T-1', attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 4 }], destDir: mkDir() },
    );
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1); // 回源一次成功
  });
});
