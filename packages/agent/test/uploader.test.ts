import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadArtifactFile } from '../src/uploader.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tr-up-'));
});
afterEach(() => vi.unstubAllGlobals());

describe('uploadArtifactFile（FILE 标记 → REST multipart）', () => {
  it('workdir 外路径拒绝（agent 侧归属校验）', async () => {
    const res = await uploadArtifactFile(
      { hubHttpBase: 'http://h', agentToken: 'tr_x', fetchFn: vi.fn() },
      { taskId: 'T-1', workdir: '/home/u/proj', filePath: '/etc/passwd', kind: 'document' },
    );
    expect(res).toEqual({ ok: false, code: 'workdir_not_allowed' });
  });

  it('文件不可读拒绝', async () => {
    const res = await uploadArtifactFile(
      { hubHttpBase: 'http://h', agentToken: 'tr_x', fetchFn: vi.fn() },
      { taskId: 'T-1', workdir: dir, filePath: join(dir, 'missing.png'), kind: 'screenshot' },
    );
    expect(res.ok).toBe(false);
    expect((res as { code: string }).code).toBe('file_unreadable');
  });

  it('成功上传返回 artifact 与 duplicate 标记', async () => {
    const file = join(dir, 'shot.png');
    writeFileSync(file, 'pngbytes');
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 201,
      json: async () => ({ artifact: { id: 1, filename: 'shot.png', kind: 'screenshot', sha256: 'a'.repeat(64) }, duplicate: false }),
    })) as unknown as typeof fetch;
    const res = await uploadArtifactFile({ hubHttpBase: 'http://h', agentToken: 'tr_x', fetchFn }, { taskId: 'T-1', workdir: dir, filePath: file, kind: 'screenshot' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.artifact.id).toBe(1);
    const call = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(call[0]).toBe('http://h/api/agent/artifacts');
    expect((call[1].headers as Record<string, string>)['x-agent-key']).toBe('Bearer tr_x');
  });

  it('Hub 拒绝（配额/魔数）透传 code', async () => {
    const file = join(dir, 'a.png');
    writeFileSync(file, 'x');
    const fetchFn = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: 'kind_mime_mismatch' }) })) as unknown as typeof fetch;
    const res = await uploadArtifactFile({ hubHttpBase: 'http://h', agentToken: 't', fetchFn }, { taskId: 'T-1', workdir: dir, filePath: file, kind: 'screenshot' });
    expect(res).toEqual({ ok: false, code: 'kind_mime_mismatch' });
  });

  it('网络异常透传 message', async () => {
    const file = join(dir, 'a.png');
    writeFileSync(file, 'x');
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const res = await uploadArtifactFile({ hubHttpBase: 'http://h', agentToken: 't', fetchFn }, { taskId: 'T-1', workdir: dir, filePath: file, kind: 'screenshot' });
    expect(res).toEqual({ ok: false, code: 'ECONNREFUSED' });
  });
});