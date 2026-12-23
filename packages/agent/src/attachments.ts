import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 任务/聊天图片附件下载（→ 本地落盘）：
 * 任务通道 GET /api/agent/artifacts/:id、聊天通道 GET /api/agent/uploads/:id（均 X-Agent-Key）；
 * 文件名净化对齐 Hub sanitizeFilename；fetchFn 注入点便于测试。失败即整体失败（调用方决定 fail 帧语义）。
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

/** 下载循环（任务/聊天通道共用）：逐张取回写 destDir；任一失败即整体失败（不留半状态给调用方裁定） */
async function downloadFiles(
  deps: AttachmentDeps,
  files: ReadonlyArray<TaskImageAttachment>,
  urlFor: (id: number) => string,
  destDir: string,
): Promise<DownloadImagesResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    await mkdir(destDir, { recursive: true });
  } catch (err) {
    return { ok: false, code: err instanceof Error ? err.message : 'mkdir_failed' };
  }
  const paths: string[] = [];
  for (const att of files) {
    try {
      const res = await fetchFn(urlFor(att.id), {
        headers: { 'x-agent-key': `Bearer ${deps.agentToken}` },
      });
      if (!res.ok) return { ok: false, code: `http_${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      const dest = join(destDir, safeFilename(att.filename));
      await writeFile(dest, buf);
      paths.push(dest);
    } catch (err) {
      return { ok: false, code: err instanceof Error ? err.message : 'network_error' };
    }
  }
  return { ok: true, paths };
}

export async function downloadTaskImages(
  deps: AttachmentDeps,
  input: { taskId: string; attachments: ReadonlyArray<TaskImageAttachment>; destDir: string },
): Promise<DownloadImagesResult> {
  return downloadFiles(deps, input.attachments, (id) => `${deps.hubHttpBase}/api/agent/artifacts/${id}`, input.destDir);
}

/** 聊天图片附件下载（chat_assign.images → 仓库外临时目录，回合 prompt 烘入本地路径供 Read 查看；
 *  回合结束由调用方清理目录——destDir 由调用方按 chat-inputs/<chat_id>-<message_id> 构造） */
export async function downloadChatImages(
  deps: AttachmentDeps,
  input: { images: ReadonlyArray<TaskImageAttachment>; destDir: string },
): Promise<DownloadImagesResult> {
  return downloadFiles(deps, input.images, (id) => `${deps.hubHttpBase}/api/agent/uploads/${id}`, input.destDir);
}