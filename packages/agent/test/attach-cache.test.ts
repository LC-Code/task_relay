/**
 * T-113 附件缓存模块单测：命中/未命中、通道前缀消歧、容量 LRU 逐出、清除与 cache_clear ack。
 */
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AttachmentCache, DEFAULT_ATTACH_CACHE_MAX_MB, handleCacheClearFrame } from '../src/attach-cache.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let root: string;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function mkRoot(): string {
  root = mkdtempSync(join(tmpdir(), 'tr-attcache-'));
  return root;
}

describe('AttachmentCache get/put', () => {
  it('未命中 → null；put 后命中 → 返回缓存路径且字节一致', async () => {
    const cache = new AttachmentCache({ root: mkRoot(), maxBytes: 1024 * 1024 });
    expect(await cache.get('uploads', 7, 'a.png')).toBeNull();
    await cache.put('uploads', 7, 'a.png', PNG);
    const hit = await cache.get('uploads', 7, 'a.png');
    expect(hit).not.toBeNull();
    const { readFileSync } = await import('node:fs');
    expect(Buffer.from(readFileSync(hit!))).toEqual(PNG);
  });

  it('通道前缀消歧：同 id 不同 channel 互不串（uploads#1 ≠ artifacts#1）', async () => {
    const cache = new AttachmentCache({ root: mkRoot(), maxBytes: 1024 * 1024 });
    await cache.put('uploads', 1, 'x.png', Buffer.from('upload-bytes'));
    await cache.put('artifacts', 1, 'x.png', Buffer.from('artifact-bytes'));
    const { readFileSync } = await import('node:fs');
    expect(Buffer.from(readFileSync((await cache.get('uploads', 1, 'x.png'))!))).toEqual(Buffer.from('upload-bytes'));
    expect(Buffer.from(readFileSync((await cache.get('artifacts', 1, 'x.png'))!))).toEqual(Buffer.from('artifact-bytes'));
  });

  it('clear → 释放字节数 = 总量且根目录消失；缺省上限 200MB', async () => {
    const r = mkRoot();
    expect(DEFAULT_ATTACH_CACHE_MAX_MB).toBe(200);
    mkdirSync(join(r, 'uploads', '1'), { recursive: true });
    writeFileSync(join(r, 'uploads', '1', 'a.png'), PNG);
    const cache = new AttachmentCache({ root: r, maxBytes: 1024 });
    const { freed_bytes } = await cache.clear();
    expect(freed_bytes).toBe(PNG.length);
    expect(existsSync(r)).toBe(false);
  });
});

describe('AttachmentCache LRU 逐出', () => {
  it('超容量 → 删最久未用 entry（mtime 锚点），保留最近使用', async () => {
    const r = mkRoot();
    const cache = new AttachmentCache({ root: r, maxBytes: PNG.length * 2 }); // 仅容 2 个 entry
    // 第一幕：put A、put B（满），put C 触发逐出 → 删最旧的 A
    await cache.put('uploads', 1, 'a.png', PNG);
    await cache.put('uploads', 2, 'b.png', PNG);
    await cache.put('uploads', 3, 'c.png', PNG);
    expect(existsSync(join(r, 'uploads', '1'))).toBe(false);
    expect(existsSync(join(r, 'uploads', '2'))).toBe(true);
    expect(existsSync(join(r, 'uploads', '3'))).toBe(true);
    // 第二幕：再 put D → 满 → 逐出最久未用的 B（写入序最早）
    await cache.put('uploads', 4, 'd.png', PNG);
    expect(existsSync(join(r, 'uploads', '2'))).toBe(false);
    expect(existsSync(join(r, 'uploads', '3'))).toBe(true);
    expect(existsSync(join(r, 'uploads', '4'))).toBe(true);
    // 第三幕（判别力核心）：get 刷新 C 的使用时间 → 再 put E 时最久未用变为 D（写入序上 C 更早，
    // 若逐出不看 mtime 锚点而看写入序/名称序会错删 C）
    expect(await cache.get('uploads', 3, 'c.png')).not.toBeNull();
    await cache.put('uploads', 5, 'e.png', PNG);
    expect(existsSync(join(r, 'uploads', '3'))).toBe(true); // C 被 get 刷新而存活
    expect(existsSync(join(r, 'uploads', '4'))).toBe(false); // D 成为最久未用被逐出
    expect(existsSync(join(r, 'uploads', '5'))).toBe(true);
  });
});

describe('handleCacheClearFrame', () => {
  it('成功 → cache_cleared{ok:true,freed_bytes}', async () => {
    const cache = new AttachmentCache({ root: mkRoot(), maxBytes: 1024 });
    await cache.put('uploads', 1, 'a.png', PNG);
    const sent: Record<string, unknown>[] = [];
    await handleCacheClearFrame((f) => sent.push(f), cache);
    expect(sent).toEqual([{ type: 'cache_cleared', ok: true, freed_bytes: PNG.length }]);
  });

  it('清除失败 → cache_cleared{ok:false,error}', async () => {
    const sent: Record<string, unknown>[] = [];
    const stub = { clear: async (): Promise<{ freed_bytes: number }> => { throw new Error('disk_error'); } } as unknown as AttachmentCache;
    await handleCacheClearFrame((f) => sent.push(f), stub);
    expect(sent).toEqual([{ type: 'cache_cleared', ok: false, error: 'disk_error' }]);
  });
});