import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { extractSvgFences, isAcceptanceSvgFilename, SVG_MIME } from '@taskrelay/shared';

/**
 * 会话 SVG 围栏转存（「从对话生成」建任务链路）：按消息序提取会话内 Agent 消息的
 * ```svg / ```svg final 围栏（shared extractSvgFences 净化）→ 内容寻址落盘 + uploads 行
 * （与 POST /api/uploads 同表同路径约定，但 mime=SVG_MIME——该端点魔数嗅探不认 svg 文本，
 * 仅本服务端可信路径产生）。uploads 行随后由 task-service.createTaskForUser 统一转写为
 * 任务附件（kind=screenshot；定稿以文件名约定识别：final-<消息id>.svg，见 shared svg.ts）。
 *
 * 幂等：同人同内容复用已有 uploads 行（同图多围栏不重复占附件额）；同内容先草稿后定稿
 * 遇到时升级文件名为定稿名（内容一致，语义以后见定稿为准）。
 */

export interface ChatSvgUpload {
  id: number;
  /** 定稿围栏（建任务合并时优先保住验收样例） */
  final: boolean;
}

/** 转存上限（张）：单会话防御性截断（附件总额度由建任务合并上限另行约束） */
const CHAT_SVG_TRANSFER_MAX = 40;

export async function materializeChatSvgUploads(
  db: Database.Database,
  dataDir: string,
  userId: number,
  chatSessionId: number,
): Promise<ChatSvgUpload[]> {
  const rows = db
    .prepare(
      "SELECT id, content FROM chat_messages WHERE chat_session_id = ? AND role = 'agent' AND kind = 'message' ORDER BY id ASC",
    )
    .all(chatSessionId) as Array<{ id: number; content: string }>;
  const out: ChatSvgUpload[] = [];
  let userDir: string | null = null;
  for (const row of rows) {
    const fences = extractSvgFences(row.content);
    let occurrence = 0;
    for (const fence of fences) {
      occurrence += 1;
      if (out.length >= CHAT_SVG_TRANSFER_MAX) return out;
      const filename = `${fence.final ? 'final' : 'svg'}-${row.id}${occurrence > 1 ? `-${occurrence}` : ''}.svg`;
      const buf = Buffer.from(fence.svg, 'utf8');
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const existing = db
        .prepare('SELECT id, filename FROM uploads WHERE user_id = ? AND sha256 = ?')
        .get(userId, sha256) as { id: number; filename: string } | undefined;
      if (existing) {
        // 同内容复用；草稿名遇定稿围栏升级为定稿名（artifact 转写取 uploads.filename）
        if (fence.final && !isAcceptanceSvgFilename(existing.filename)) {
          db.prepare('UPDATE uploads SET filename = ? WHERE id = ?').run(filename, existing.id);
        }
        out.push({ id: existing.id, final: fence.final });
        continue;
      }
      const storagePath = `uploads/${userId}/${sha256}.svg`;
      const info = db
        .prepare('INSERT INTO uploads (user_id, filename, mime_type, size, storage_path, sha256) VALUES (?, ?, ?, ?, ?, ?)')
        .run(userId, filename, SVG_MIME, buf.length, storagePath, sha256);
      if (userDir === null) {
        await mkdir(join(dataDir, 'uploads', String(userId)), { recursive: true });
        userDir = join(dataDir, 'uploads', String(userId));
      }
      await writeFile(join(dataDir, storagePath), buf);
      out.push({ id: Number(info.lastInsertRowid), final: fence.final });
    }
  }
  return out;
}
