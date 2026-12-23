import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadChatImages, downloadTaskImages, safeFilename } from '../src/attachments.js';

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