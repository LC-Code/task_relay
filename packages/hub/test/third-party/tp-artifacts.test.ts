/**
 * 第三方验收 F：产物服务对抗测试（PRD F5 / architecture §6 产物加固 / security S-M10、H1、H4）。
 * 覆盖：魔数×kind 全组合矩阵、sha256 小写契约、配额边界、路径穿越文件名、
 * 20MB 上限（PRD F5「≤20MB」）、下载头（inline/attachment 白名单+nosniff+RFC5987）、
 * REST 上传通道归属与 Content-Type spoofing 防御。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LIMITS } from '@taskrelay/shared';
import type { Ctx } from './helpers.js';
import { authHeader, loginToken, mkProject, mkTask, mkUser, multipartBody, startCtx, stopCtx } from './helpers.js';
import { detectMime, downloadMeta, sanitizeFilename, uploadArtifact, MAX_FILES_PER_TASK } from '../../src/services/artifact-service.js';
import { assignTask, createAgent, insertArtifact } from '../../src/db/index.js';
import { generateAgentToken } from '../../src/auth/tokens.js';

let ctx: Ctx;
let id: number;
let proj: { id: number };
let tok: string;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('gif-body')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x00, 0x00, 0x00, 0x00]), Buffer.from('WEBPVP8 '), Buffer.from('webp-body')]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('pdf-body')]);
const HTML = Buffer.from('<!doctype html>\n<html><body>hi</body></html>');
const RANDOM = Buffer.from('this-is-random-bytes-not-any-magic');

type Payload = { name: string; buf: Buffer; mime: string | null };
const PAYLOADS: Payload[] = [
  { name: 'png', buf: PNG, mime: 'image/png' },
  { name: 'jpeg', buf: JPEG, mime: 'image/jpeg' },
  { name: 'gif', buf: GIF, mime: 'image/gif' },
  { name: 'webp', buf: WEBP, mime: 'image/webp' },
  { name: 'pdf', buf: PDF, mime: 'application/pdf' },
  { name: 'html', buf: HTML, mime: 'text/html' },
  { name: 'random', buf: RANDOM, mime: null },
];

/** kind 白名单（独立从 PRD F5/architecture §6 推导：screenshot=四类图内联预览；document=pdf+png/jpeg；html=text/html；other=任意附件） */
const KIND_EXPECTED: Record<string, Record<string, boolean>> = {
  png: { screenshot: true, document: true, html: false, other: true },
  jpeg: { screenshot: true, document: true, html: false, other: true },
  gif: { screenshot: true, document: false, html: false, other: true },
  webp: { screenshot: true, document: false, html: false, other: true },
  pdf: { screenshot: false, document: true, html: false, other: true },
  html: { screenshot: false, document: false, html: true, other: true },
  random: { screenshot: false, document: false, html: false, other: true },
};

function freshTask(title: string) {
  return mkTask(ctx.db, id, proj.id, title);
}

beforeAll(async () => {
  ctx = await startCtx('artifacts');
  id = mkUser(ctx.db, 'art-a@tp.test').id;
  proj = mkProject(ctx.db, id, '/home/art/proj');
  tok = await loginToken(ctx.app, 'art-a@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

describe('F1 魔数检测（服务端推导，不信任上传字段）', () => {
  it('七类载荷魔数→mime 正确；未知载荷 null', () => {
    for (const p of PAYLOADS) {
      expect(detectMime(p.buf)?.mime ?? null, p.name).toBe(p.mime);
    }
  });

  it('sanitizeFilename：穿越/绝对路径/控制字符/空名', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('/etc/shadow')).toBe('shadow');
    expect(sanitizeFilename('..\\..\\win.exe')).toBe('win.exe');
    expect(sanitizeFilename('a\u0000b.png')).toBe('ab.png');
    expect(sanitizeFilename('   ')).toBe('artifact');
    expect(sanitizeFilename('..')).toBe('artifact');
  });
});

describe('F2 魔数 × kind 全组合矩阵（7 载荷 × 4 kind）', () => {
  it.each(PAYLOADS)('$name × 各 kind：接受/拒绝与文档白名单一致', (p) => {
    for (const kind of ['screenshot', 'document', 'html', 'other'] as const) {
      const t = freshTask(`mx-${p.name}-${kind}`);
      const r = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: `f.${p.name}`, kind, buf: p.buf });
      const shouldAccept = KIND_EXPECTED[p.name]![kind]!;
      if (shouldAccept) {
        expect(r.ok, `${p.name}→${kind}`).toBe(true);
        if (r.ok) {
          expect(r.artifact.mime_type, `${p.name}→${kind} mime`).toBe(kind === 'other' ? 'application/octet-stream' : p.mime);
          expect(r.artifact.sha256).toMatch(/^[0-9a-f]{64}$/); // 小写 hex 契约
        }
      } else {
        expect(r.ok, `${p.name}→${kind} must be rejected`).toBe(false);
        if (!r.ok) expect(['kind_mime_mismatch', 'mime_undetectable']).toContain(r.code);
      }
    }
  });

  it('sha256 = 内容真实哈希；size = 字节数（下载完整性/去重依据）', () => {
    const t = freshTask('sha-check');
    const r = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: 'a.png', kind: 'screenshot', buf: PNG });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.artifact.sha256).toBe(createHash('sha256').update(PNG).digest('hex'));
      expect(r.artifact.size).toBe(PNG.length);
    }
  });

  it('storage_path 服务端生成：artifacts/{uid}/{pubId}/ 前缀、不含上传文件名、无穿越段', () => {
    const t = freshTask('path-check');
    const r = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: '../../evil.png', kind: 'screenshot', buf: PNG });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.artifact.storage_path.startsWith(`artifacts/${id}/${t.public_id}/`)).toBe(true);
      expect(r.artifact.storage_path).not.toContain('..');
      expect(r.artifact.storage_path).not.toContain('evil');
      expect(r.artifact.filename).toBe('evil.png'); // 仅 basename 留存
    }
  });
});

describe('F3 去重与配额（PRD F5：(task_id,sha256) UNIQUE 去重；每任务配额）', () => {
  it('同任务重复内容 → duplicate 返回既有 id；跨任务不去重', () => {
    const t = freshTask('dedup');
    const first = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: 'a.png', kind: 'screenshot', buf: PNG });
    const second = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: 'copy.png', kind: 'screenshot', buf: PNG });
    expect(second.ok && second.duplicate).toBe(true);
    if (second.ok && first.ok) expect(second.artifact.id).toBe(first.artifact.id);
    const t2 = freshTask('dedup2');
    const other = uploadArtifact(ctx.db, { task_public_id: t2.public_id, user_id: id, filename: 'a.png', kind: 'screenshot', buf: PNG });
    expect(other.ok && !other.duplicate).toBe(true);
  });

  it('配额边界：恰 MAX_FILES_PER_TASK 接受，第 MAX+1 拒绝 quota_exceeded', () => {
    const t = freshTask('quota');
    for (let i = 0; i < MAX_FILES_PER_TASK; i++) {
      const buf = Buffer.concat([PNG, Buffer.from(`pad-${i}`)]);
      const r = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: `q${i}.png`, kind: 'screenshot', buf });
      if (!r.ok) throw new Error(`seed ${i} failed: ${r.code}`);
    }
    const over = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: 'over.png', kind: 'screenshot', buf: Buffer.concat([PNG, Buffer.from('over-pad')]) });
    expect(over).toEqual({ ok: false, code: 'quota_exceeded' });
  });
});

describe('F4 20MB 上限（PRD F5「≤20MB」/ cc §5「配额/20MB/魔数拒绝」）', () => {
  it('[SPEC] 2MB 载荷（远小于 20MB）应被接受', () => {
    const t = freshTask('size-2mb');
    const buf = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024, 7)]);
    const r = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: 'big.png', kind: 'screenshot', buf });
    expect(r.ok, `2MB upload must pass under 20MB cap, got ${r.ok ? 'ok' : r.code}`).toBe(true);
    expect(LIMITS.ATTACHMENT_MAX_BYTES, 'ATTACHMENT_MAX_BYTES must be 20MB').toBe(20 * 1024 * 1024);
  });

  it('[SPEC] 恰 20MB 接受、20MB+1 拒绝 size_exceeded', () => {
    const cap = 20 * 1024 * 1024;
    const t = freshTask('size-boundary');
    const atCap = Buffer.concat([PNG, Buffer.alloc(cap - PNG.length, 9)]);
    const r1 = uploadArtifact(ctx.db, { task_public_id: t.public_id, user_id: id, filename: 'cap.png', kind: 'screenshot', buf: atCap });
    expect(r1.ok, 'exactly 20MB must pass').toBe(true);
    const t2 = freshTask('size-over');
    const over = Buffer.concat([PNG, Buffer.alloc(cap - PNG.length + 1, 9)]);
    const r2 = uploadArtifact(ctx.db, { task_public_id: t2.public_id, user_id: id, filename: 'over.png', kind: 'screenshot', buf: over });
    expect(r2).toEqual({ ok: false, code: 'size_exceeded' });
  });
});

describe('F5 REST 上传/下载通道（integration）', () => {
  it('agent 上传：Content-Type spoofing 无效（GIF 字节标 image/png → 拒）；合法 png → 201+下载回环', async () => {
    const { token, hash } = generateAgentToken();
    const agent = createAgent(ctx.db, { user_id: id, project_id: proj.id, name: 'up', token_hash: hash, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    const t = freshTask('dl');
    assignTask(ctx.db, t.id, id, agent.id);
    const upload = (body: Buffer, boundary: string) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/agent/artifacts',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-agent-key': `Bearer ${token}` },
        payload: body,
      });
    // spoofing：PDF 字节 + image/png 声明 + kind screenshot → 服务端魔数推导拒收（不信任 Content-Type）
    const spoof = multipartBody({ task_id: t.public_id, kind: 'screenshot' }, { filename: 'fake.png', content: PDF, contentType: 'image/png' });
    const r1 = await upload(spoof.body, spoof.boundary);
    expect(r1.statusCode).toBe(400);
    expect(r1.json().error).toBe('kind_mime_mismatch');
    // 合法 png（非 ASCII 文件名）→ 201；下载头核验（inline/nosniff/RFC5987/完整性）
    const fname = '截图 报告.png';
    const ok = multipartBody({ task_id: t.public_id, kind: 'screenshot', title: '截图' }, { filename: fname, content: PNG, contentType: 'image/png' });
    const r2 = await upload(ok.body, ok.boundary);
    expect(r2.statusCode).toBe(201);
    const artId = r2.json().artifact.id as number;
    const dl = await ctx.app.inject({ method: 'GET', url: `/api/artifacts/${artId}`, headers: authHeader(tok) });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-type']).toBe('image/png');
    expect(dl.headers['content-disposition']).toContain('inline');
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    expect(dl.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent(fname)}`);
    expect(Buffer.from(dl.rawPayload)).toEqual(PNG); // 下载完整性
  });

  it('下载渲染安全：html/pdf/other → attachment；png → inline；nosniff 恒在（security H4）', async () => {
    const cases: Array<{ kind: string; buf: Buffer; mime: string; filename: string; disposition: string }> = [
      { kind: 'html', buf: HTML, mime: 'text/html', filename: 'p.html', disposition: 'attachment' },
      { kind: 'document', buf: PDF, mime: 'application/pdf', filename: 'p.pdf', disposition: 'attachment' },
      { kind: 'other', buf: RANDOM, mime: 'application/octet-stream', filename: 'p.bin', disposition: 'attachment' },
      { kind: 'screenshot', buf: PNG, mime: 'image/png', filename: 'p.png', disposition: 'inline' },
    ];
    for (const c of cases) {
      const t = freshTask(`dl-${c.kind}`);
      const sha = createHash('sha256').update(c.buf).digest('hex');
      const storage = `artifacts/${id}/${t.public_id}/f${c.kind}`;
      mkdirSync(join(ctx.dataDir, 'artifacts', String(id), t.public_id), { recursive: true });
      writeFileSync(join(ctx.dataDir, storage), c.buf);
      const art = insertArtifact(ctx.db, {
        task_id: t.id,
        user_id: id,
        filename: c.filename,
        title: null,
        kind: c.kind,
        mime_type: c.mime,
        size: c.buf.length,
        storage_path: storage,
        sha256: sha,
      });
      const dl = await ctx.app.inject({ method: 'GET', url: `/api/artifacts/${art.id}`, headers: authHeader(tok) });
      expect(dl.statusCode).toBe(200);
      expect(dl.headers['content-disposition'], c.kind).toContain(c.disposition);
      expect(dl.headers['x-content-type-options']).toBe('nosniff');
    }
    // downloadMeta 纯函数：内联白名单外一律 attachment（SVG 等不可内联）
    expect(downloadMeta({ mime_type: 'image/svg+xml', filename: 'x.svg', kind: 'other' }).disposition).toBe('attachment');
  });
});