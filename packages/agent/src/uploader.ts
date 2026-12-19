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
  form.set('file', new Blob([new Uint8Array(buf)], { type: 'application/octet-stream' }), input.filePath.split('/').pop() ?? 'artifact');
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