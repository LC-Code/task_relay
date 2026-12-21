import { readFile } from 'node:fs/promises';
import { segmentAwareContains } from './config.js';

/**
 * 产物上传（PRD F5）：FILE 标记 → REST multipart POST /api/agent/artifacts。
 * Agent 侧先做 workdir 归属校验（realpath 段感知），Hub 侧再做魔数/配额/去重校验。
 */

export interface UploadResultOk {
  ok: true;
  artifact: { id: number; filename: string; kind: string; sha256: string };
  duplicate: boolean;
}
export interface UploadResultErr {
  ok: false;
  code: string;
}
export type UploadResult = UploadResultOk | UploadResultErr;

export interface UploaderDeps {
  hubHttpBase: string;
  agentToken: string;
  fetchFn?: typeof fetch;
}

/** 扩展名 → 声明 mime：multipart part 的 Content-Type 须与 Hub 魔数推导一致，否则 kind_mime_mismatch 拒收 */
const EXT_MIMES: ReadonlyArray<[ext: string, mime: string]> = [
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.pdf', 'application/pdf'],
  ['.html', 'text/html'],
  ['.htm', 'text/html'],
];

function declaredMimeFor(filePath: string): string {
  const p = filePath.replace(/\\/g, '/').toLowerCase();
  for (const [ext, mime] of EXT_MIMES) if (p.endsWith(ext)) return mime;
  return 'application/octet-stream';
}

export async function uploadArtifactFile(
  deps: UploaderDeps,
  input: { taskId: string; workdir: string; filePath: string; kind: string },
): Promise<UploadResult> {
  // Agent 侧归属校验：FILE 路径必须落在任务 workdir 内（段感知）
  if (!segmentAwareContains(input.workdir, input.filePath)) {
    return { ok: false, code: 'workdir_not_allowed' };
  }
  let buf: Buffer;
  try {
    buf = await readFile(input.filePath);
  } catch {
    return { ok: false, code: 'file_unreadable' };
  }
  const form = new FormData();
  form.set('task_id', input.taskId);
  form.set('kind', input.kind);
  form.set('file', new Blob([new Uint8Array(buf)], { type: declaredMimeFor(input.filePath) }), input.filePath.split('/').pop() ?? 'artifact');
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const res = await fetchFn(`${deps.hubHttpBase}/api/agent/artifacts`, {
      method: 'POST',
      headers: { 'x-agent-key': `Bearer ${deps.agentToken}` },
      body: form,
    });
    const body = (await res.json()) as { artifact?: UploadResultOk['artifact']; duplicate?: boolean; error?: string };
    if (!res.ok || !body.artifact) return { ok: false, code: body.error ?? `http_${res.status}` };
    return { ok: true, artifact: body.artifact, duplicate: body.duplicate ?? false };
  } catch (err) {
    return { ok: false, code: err instanceof Error ? err.message : 'network_error' };
  }
}