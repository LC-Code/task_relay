import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 任务图片附件下载（assign.attachments → 本地落盘）：
 * GET /api/agent/artifacts/:id（X-Agent-Key）；文件名净化对齐 Hub sanitizeFilename；
 * fetchFn 注入点便于测试。失败即整体失败（调用方决定 fail 帧语义）。
 */

export interface TaskImageAttachment {
  id: number;
  filename: string;
  mime_type: string;
  size: number;
}

export interface AttachmentDeps {
  hubHttpBase: string;
  agentToken: string;
  fetchFn?: typeof fetch;
}

/** 文件名净化：仅 basename、剥离控制字符与穿越段；空回落 image */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'image';
  return cleaned;
}

export type DownloadImagesResult = { ok: true; paths: string[] } | { ok: false; code: string };

export async function downloadTaskImages(
  deps: AttachmentDeps,
  input: { taskId: string; attachments: ReadonlyArray<TaskImageAttachment>; destDir: string },
): Promise<DownloadImagesResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    await mkdir(input.destDir, { recursive: true });
  } catch (err) {
    return { ok: false, code: err instanceof Error ? err.message : 'mkdir_failed' };
  }
  const paths: string[] = [];
  for (const att of input.attachments) {
    try {
      const res = await fetchFn(`${deps.hubHttpBase}/api/agent/artifacts/${att.id}`, {
        headers: { 'x-agent-key': `Bearer ${deps.agentToken}` },
      });
      if (!res.ok) return { ok: false, code: `http_${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      const dest = join(input.destDir, safeFilename(att.filename));
      await writeFile(dest, buf);
      paths.push(dest);
    } catch (err) {
      return { ok: false, code: err instanceof Error ? err.message : 'network_error' };
    }
  }
  return { ok: true, paths };
}