import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { ARTIFACT_KINDS, INLINE_PREVIEW_MIMES, LIMITS, SVG_MIME, type ArtifactKind } from '@taskrelay/shared';
import { getTaskByPublicId, insertArtifact } from '../db/repositories.js';
import type { ArtifactRow } from '../db/types.js';

/**
 * 产物服务（PRD F5 / security S-M10）：魔数→mime 服务端推导、kind 一致性校验、
 * (task_id,sha256) 去重、配额、路径穿越防护、下载渲染安全元数据。
 */

export const MAX_FILES_PER_TASK = 200;

export interface DetectedMime {
  mime: string;
  ext: string;
}

const KIND_ALLOWED_MIMES: Readonly<Record<ArtifactKind, readonly string[]>> = {
  screenshot: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  effect: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], // 可视化验收效果图（Agent 回传）：与参考图同四类图白名单
  document: ['application/pdf', 'image/png', 'image/jpeg'],
  html: ['text/html'],
  other: ['application/octet-stream'],
};

/** 魔数/内容嗅探→mime；未知返回 null（不信任上传字段） */
export function detectMime(buf: Buffer): DetectedMime | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (buf.length >= 6 && buf.slice(0, 6).toString('latin1') === 'GIF89a') {
    return { mime: 'image/gif', ext: '.gif' };
  }
  if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') {
    return { mime: 'image/webp', ext: '.webp' };
  }
  if (buf.length >= 5 && buf.slice(0, 5).toString('latin1') === '%PDF-') {
    return { mime: 'application/pdf', ext: '.pdf' };
  }
  const head = buf.slice(0, 64).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<!doctype') || head.startsWith('<')) {
    return { mime: 'text/html', ext: '.html' };
  }
  return null;
}

/** 文件名净化：仅 basename、剥离控制字符与穿越段 */
export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'artifact';
  return cleaned;
}

export type UploadResult =
  | { ok: true; artifact: ArtifactRow; duplicate?: boolean }
  | { ok: false; code: 'task_not_found' | 'kind_invalid' | 'size_exceeded' | 'kind_mime_mismatch' | 'mime_undetectable' | 'quota_exceeded' };

export function uploadArtifact(
  db: Database.Database,
  input: { task_public_id: string; user_id: number; filename: string; kind: string; buf: Buffer; declaredMime?: string },
): UploadResult {
  const task = getTaskByPublicId(db, input.task_public_id);
  if (!task || task.user_id !== input.user_id) return { ok: false, code: 'task_not_found' };
  if (!(ARTIFACT_KINDS as readonly string[]).includes(input.kind)) return { ok: false, code: 'kind_invalid' };
  if (input.buf.length > LIMITS.ATTACHMENT_MAX_BYTES) return { ok: false, code: 'size_exceeded' };

  const kind = input.kind as ArtifactKind;
  const detected = detectMime(input.buf);
  let mime: string;
  let ext: string;
  if (kind === 'other') {
    mime = 'application/octet-stream';
    ext = '';
  } else {
    if (!detected) return { ok: false, code: 'mime_undetectable' };
    // Content-Type 声明 spoofing 无效：声明与魔数不一致即拒。
    // application/octet-stream 是 multipart 无类型二进制的缺省声明（无主张信息，agent FormData 即如此），视为未声明
    const declared = input.declaredMime?.trim().toLowerCase();
    if (declared && declared !== 'application/octet-stream' && declared !== detected.mime) return { ok: false, code: 'kind_mime_mismatch' };
    if (!KIND_ALLOWED_MIMES[kind].includes(detected.mime)) return { ok: false, code: 'kind_mime_mismatch' };
    mime = detected.mime;
    ext = detected.ext;
  }

  const count = (db.prepare('SELECT COUNT(*) AS n FROM artifacts WHERE task_id = ?').get(task.id) as { n: number }).n;
  if (count >= MAX_FILES_PER_TASK) return { ok: false, code: 'quota_exceeded' };

  const sha256 = createHash('sha256').update(input.buf).digest('hex'); // 小写 hex 契约
  const existing = db
    .prepare('SELECT * FROM artifacts WHERE task_id = ? AND sha256 = ?')
    .get(task.id, sha256) as ArtifactRow | undefined;
  if (existing) return { ok: true, duplicate: true, artifact: existing };

  const storagePath = `artifacts/${input.user_id}/${task.public_id}/${randomBytes(8).toString('hex')}${ext}`;
  const artifact = insertArtifact(db, {
    task_id: task.id,
    user_id: input.user_id,
    filename: sanitizeFilename(input.filename),
    title: null,
    kind,
    mime_type: mime,
    size: input.buf.length,
    storage_path: storagePath,
    sha256,
  });
  return { ok: true, artifact };
}

/** 下载元数据：INLINE_PREVIEW_MIMES 内联，其余一律 attachment（security H4） */
export function downloadMeta(row: Pick<ArtifactRow, 'mime_type' | 'filename' | 'kind'>): { contentType: string; disposition: string; filename: string } {
  const inline = (INLINE_PREVIEW_MIMES as readonly string[]).includes(row.mime_type);
  return {
    contentType: row.mime_type,
    disposition: inline ? 'inline' : 'attachment',
    filename: row.filename,
  };
}

/** svg 附件下载防直接打开 XSS（净化拒 `<script` 之外的双保险）：CSP sandbox 使即便混入的
 *  脚本也在沙盒上下文不执行。svg 不在 INLINE_PREVIEW_MIMES 内（disposition=attachment），
 *  本守卫覆盖直接打开/另存后经服务端响应查看两种路径。四个下载路由统一调用。 */
export function applySvgDownloadGuard(reply: { header: (name: string, value: string) => unknown }, mime: string): void {
  if (mime === SVG_MIME) reply.header('Content-Security-Policy', 'sandbox');
}

export function getArtifactByStorageId(db: Database.Database, id: number, userId: number): ArtifactRow | null {
  const row = db.prepare('SELECT * FROM artifacts WHERE id = ? AND user_id = ?').get(id, userId) as ArtifactRow | undefined;
  return row ?? null;
}