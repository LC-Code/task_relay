import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  downgradeSvgFilename,
  extractSvgFences,
  isAcceptanceSvgFilename,
  SVG_MIME,
} from '@taskrelay/shared';

/**
 * 会话 SVG 围栏转存（「从对话生成」建任务链路）：按消息序提取会话内 Agent 消息的
 * ```svg / ```svg final <方面词> 围栏（shared extractSvgFences 净化）→ 内容寻址落盘 +
 * uploads 行（与 POST /api/uploads 同表同路径约定，但 mime=SVG_MIME——该端点魔数嗅探不认
 * svg 文本，仅本服务端可信路径产生）。uploads 行随后由 task-service.createTaskForUser 统一
 * 转写为任务附件（kind=screenshot；定稿以文件名约定识别：final-<消息id>.svg，见 shared svg.ts）。
 *
 * 单定稿约束（T-111）：定稿按方面分组（方面词来自围栏 info，未带归默认方面），单一方面只保留
 * 最新一次定稿围栏对应的 uploads 行；被取代的旧定稿行改名降级 old-final-<消息id>.svg
 * （web 徽章/验收块/assign 附件据文件名约定自动排除）。同一行若在多个方面均为最新定稿则不降级。
 *
 * 幂等：同人同内容复用已有 uploads 行（同图多围栏不重复占附件额）；同内容先草稿后定稿
 * 遇到时升级文件名为定稿名（内容一致，语义以后见定稿为准）。
 */

export interface ChatSvgUpload {
  id: number;
  /** 当前定稿（建任务合并时优先保住验收样例）；被同方面新定稿取代的行 = false */
  final: boolean;
}

/** 定稿围栏出现记录（转存序），供方面分组取最新 */
interface FinalEncounter {
  uploadId: number;
  aspect: string;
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
  const finalEncounters: FinalEncounter[] = [];
  let userDir: string | null = null;
  for (const row of rows) {
    const fences = extractSvgFences(row.content);
    let occurrence = 0;
    for (const fence of fences) {
      occurrence += 1;
      if (out.length >= CHAT_SVG_TRANSFER_MAX) return downgradeSuperseded(db, finalEncounters, out);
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
        if (fence.final) finalEncounters.push({ uploadId: existing.id, aspect: fence.aspect });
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
      if (fence.final) finalEncounters.push({ uploadId: Number(info.lastInsertRowid), aspect: fence.aspect });
    }
  }
  return downgradeSuperseded(db, finalEncounters, out);
}

/**
 * 单定稿约束落地（T-111）：按方面分组定稿出现序（encounters 已按转存序），单一方面只保留
 * 最新一次出现对应的 uploads 行；其余定稿行（在该方面的所有出现均非最新）改名降级
 * old-final-*.svg，并把 out 中对应条目 final 置 false（建任务合并优先级随之降为草稿档）。
 * 同一行在多个方面均为最新定稿时不降级（如旧内容同时是另一方面的唯一/最新定稿）。
 */
function downgradeSuperseded(
  db: Database.Database,
  encounters: FinalEncounter[],
  out: ChatSvgUpload[],
): ChatSvgUpload[] {
  if (encounters.length === 0) return out;
  // 每方面最新定稿行（encounters 按序遍历，后见覆盖先见）
  const latestByAspect = new Map<string, number>();
  for (const e of encounters) latestByAspect.set(e.aspect, e.uploadId);
  // 行级判定：行的定稿方面集合 vs 其中为最新的方面集合——全非最新才降级
  const finalAspects = new Map<number, Set<string>>();
  const currentAspects = new Map<number, Set<string>>();
  for (const e of encounters) {
    if (!finalAspects.has(e.uploadId)) finalAspects.set(e.uploadId, new Set());
    finalAspects.get(e.uploadId)!.add(e.aspect);
    if (latestByAspect.get(e.aspect) === e.uploadId) {
      if (!currentAspects.has(e.uploadId)) currentAspects.set(e.uploadId, new Set());
      currentAspects.get(e.uploadId)!.add(e.aspect);
    }
  }
  // 行在其定稿方面上全非最新 → 降级（任一方面仍为最新则保留定稿名，该方面验收基线不丢）
  const superseded = new Set<number>();
  for (const uploadId of finalAspects.keys()) {
    const current = currentAspects.get(uploadId);
    if (!current || current.size === 0) superseded.add(uploadId);
  }
  if (superseded.size > 0) {
    const select = db.prepare('SELECT filename FROM uploads WHERE id = ?');
    const rename = db.prepare('UPDATE uploads SET filename = ? WHERE id = ?');
    for (const uploadId of superseded) {
      const row = select.get(uploadId) as { filename: string } | undefined;
      if (!row) continue;
      const downgraded = downgradeSvgFilename(row.filename);
      if (downgraded !== null) rename.run(downgraded, uploadId);
    }
  }
  return out.map((e) => (superseded.has(e.id) ? { ...e, final: false } : e));
}
