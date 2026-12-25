import type Database from 'better-sqlite3';
import {
  CHAT_CONTEXT_MAX_MESSAGES,
  CHAT_CONTEXT_MSG_MAX,
  CHAT_EXPIRE_S,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_PER_MSG,
  CHAT_MESSAGE_CAP,
  CHAT_SESSION_CAP,
  CHAT_SESSION_LIST_LIMIT,
  CHAT_SESSION_PREVIEW_MAX,
  CHAT_SUMMARY_TRANSCRIPT_MESSAGES,
  CHAT_SUMMARY_TRANSCRIPT_MSG_MAX,
  CHAT_TIMEOUT_S,
  TEXT_MAX,
  type ChatImageAttachment,
  type ChatMessageDTO,
  type ChatSessionDTO,
  type ChatSessionListItemDTO,
  type ChatSessionStatus,
  type ChatSessionTaskRef,
} from '@taskrelay/shared';
import { getProject, getTask, getTaskByPublicId } from '../db/repositories.js';
import type { ChatMessageRow, ChatSessionRow, ProjectRow, TaskRow, UploadRow } from '../db/types.js';

/**
 * 需求沟通聊天服务层：创建任务前与 Agent 对话澄清需求（T-41 聊天功能）。
 * 独立于任务状态机（不动 TASK_TRANSITIONS）；实时性：handleChatReply/handleChatFail 返回落库
 * 消息行，由 gateway 经 USER_PUSH `chat.event` 帧推送会话属主（P1 第 8 帧）；REST 轮询保留作兜底。
 * IDOR：所有入口按 user 归属校验（404 语义 = not_found）。
 * 回合派发：postMessage/requestSummary 返回 dispatch（chat_assign 帧 + agentId），由路由层
 * 经 wsHub.agentSend 发出（chat-service 不 import gateway，避免循环依赖）。
 */

export type ChatServiceResult<T = object> = { ok: true } & T | { ok: false; code: string };

/** 一轮聊天的派发意图（路由层发帧；agentId 已由路由层确认连接存活） */
export interface ChatDispatch {
  agentId: number;
  frame: Record<string, unknown>;
}

const SUMMARY_TITLE_MAX = 500;
/** 沟通总结烘入 assign prompt 的描述截断 */
const SUMMARY_DESCRIPTION_MAX = 2000;
/** 接续源任务上下文块字段截断（描述/结果摘要；与 task-service 源摘要 SUMMARY_MAX 同量级） */
const SOURCE_CONTEXT_FIELD_MAX = 800;

/* ---------- 行 ↔ DTO ---------- */

/** attachments_json 防御性解析：非数组/元素形状不合 → 丢弃该项（损坏 JSON → 空数组，不让历史读取 500） */
export function parseChatAttachments(json: string | null): ChatImageAttachment[] {
  if (!json) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: ChatImageAttachment[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const o = item as Record<string, unknown>;
    if (
      typeof o.id === 'number' &&
      Number.isInteger(o.id) &&
      o.id >= 1 &&
      typeof o.filename === 'string' &&
      typeof o.mime_type === 'string' &&
      typeof o.size === 'number'
    ) {
      out.push({ id: o.id, filename: o.filename, mime_type: o.mime_type, size: o.size });
    }
  }
  return out;
}

/** 会话绑定任务引用（互链，T-β）：最近一条 chat_session_id 指向本会话的任务行——
 *  converted 徽章「已转化 T-xx」+「接续任务」followup 预填源 / active 伴随任务标识；
 *  无绑定任务 → null。取消软解绑的任务行仍持引用（重排队恢复绑定判据），故 latest-by-id 取 */
export function boundTaskRefOf(db: Database.Database, sessionId: number): ChatSessionTaskRef | null {
  const row = db
    .prepare('SELECT public_id, status FROM tasks WHERE chat_session_id = ? ORDER BY id DESC LIMIT 1')
    .get(sessionId) as { public_id: string; status: string } | undefined;
  return row ? { public_id: row.public_id, status: row.status as ChatSessionTaskRef['status'] } : null;
}

/** 会话行 → DTO（含绑定任务引用；db 由调用方传入——路由层单例 req.server.db） */
export function toChatSessionDTO(db: Database.Database, row: ChatSessionRow): ChatSessionDTO {
  let summary: ChatSessionDTO['summary'] = null;
  if (row.summary_json) {
    const parsed = parseSummaryJson(row.summary_json);
    if (parsed) summary = parsed;
  }
  return {
    id: row.id,
    project_id: row.project_id,
    status: row.status,
    session_id: row.session_id,
    summary,
    task: boundTaskRefOf(db, row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function toChatMessageDTO(row: ChatMessageRow): ChatMessageDTO {
  return {
    id: row.id,
    role: row.role,
    kind: row.kind,
    content: row.content,
    status: row.status,
    error: row.error,
    attachments: parseChatAttachments(row.attachments_json),
    created_at: row.created_at,
  };
}

export function getChatSessionRow(db: Database.Database, id: number, userId: number): ChatSessionRow | null {
  return (db.prepare('SELECT * FROM chat_sessions WHERE id = ? AND user_id = ?').get(id, userId) as ChatSessionRow | undefined) ?? null;
}

/* ---------- 会话生命周期 ---------- */

/** 建会话前置校验（创建两路径共用：不带消息旧调用 / 带首条消息原子路径）：
 *  项目归属（project_not_found）+ followup 归属同项目（source_not_found）+ 活跃上限
 *  （chat_session_cap）——全部前置通过才允许落库（与 project 同批前置防半途失败） */
function chatSessionCreateGuards(
  db: Database.Database,
  userId: number,
  projectId: number,
  followupOf?: string | null,
): { ok: true; sourceTaskId: number | null } | { ok: false; code: string } {
  if (!getProject(db, projectId, userId)) return { ok: false, code: 'project_not_found' };
  let sourceTaskId: number | null = null;
  if (followupOf) {
    const src = getTaskByPublicId(db, followupOf);
    if (!src || src.user_id !== userId || src.project_id !== projectId) return { ok: false, code: 'source_not_found' };
    sourceTaskId = src.id;
  }
  const active = (db.prepare("SELECT COUNT(*) AS n FROM chat_sessions WHERE user_id = ? AND status = 'active'").get(userId) as { n: number }).n;
  if (active >= CHAT_SESSION_CAP) return { ok: false, code: 'chat_session_cap' };
  return { ok: true, sourceTaskId };
}

/** 创建聊天会话（不带消息旧路径，兼容既有调用；T-α 后 Web 草稿态不再使用——
 *  会话仅在首条消息发出时经 createChatSessionWithFirstMessageForUser 原子创建）。
 *  followupOf（T-编号，可选）：接续任务场景——归属+同项目校验后落库 source_task_id
 *  （内部 id，无 FK 同 tasks.chat_session_id 先例）→ 首轮 prompt 烘入【源任务上下文】块 */
export function createChatSessionForUser(
  db: Database.Database,
  userId: number,
  projectId: number,
  followupOf?: string | null,
): ChatServiceResult<{ session: ChatSessionRow }> {
  const guards = chatSessionCreateGuards(db, userId, projectId, followupOf);
  if (!guards.ok) return guards;
  const info = db.prepare('INSERT INTO chat_sessions (user_id, project_id, source_task_id) VALUES (?, ?, ?)').run(
    userId,
    projectId,
    guards.sourceTaskId,
  );
  const row = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatSessionRow;
  return { ok: true, session: row };
}

/** 建会话并携首条消息原子完成（T-α 草稿态首条消息建会话）：全部校验（项目归属 /
 *  followup 归属 / 活跃上限 / 图片引用归属与大小）前置通过后，单事务落会话 + 首条
 *  pending 消息——任一步失败不落库（零孤儿：不再产生空会话行）。返回派发意图
 *  （首轮 prompt 自带角色块 / 接续源任务上下文，同 postChatMessageForUser 首轮语义）。
 *  纯图消息合法（content 空 + 带图）；空文本且无图 → invalid_request（与消息路由一致） */
export function createChatSessionWithFirstMessageForUser(
  db: Database.Database,
  userId: number,
  projectId: number,
  content: string,
  agentId: number,
  opts: { followupOf?: string | null; imageIds?: number[] } = {},
): ChatServiceResult<{ session: ChatSessionRow; message: ChatMessageRow; dispatch: ChatDispatch }> {
  const guards = chatSessionCreateGuards(db, userId, projectId, opts.followupOf);
  if (!guards.ok) return guards;
  const imageIds = opts.imageIds ?? [];
  if (content.trim() === '' && imageIds.length === 0) return { ok: false, code: 'invalid_request' };
  const refs = imageIds.length > 0 ? resolveChatImageRefs(db, userId, imageIds) : { ok: true as const, attachments: [] as ChatImageAttachment[] };
  if (!refs.ok) return { ok: false, code: refs.code };
  const project = getProject(db, projectId, userId);
  const attachmentsJson = refs.attachments.length > 0 ? JSON.stringify(refs.attachments) : null;
  const { session, message } = db.transaction(() => {
    const sInfo = db.prepare('INSERT INTO chat_sessions (user_id, project_id, source_task_id) VALUES (?, ?, ?)').run(
      userId,
      projectId,
      guards.sourceTaskId,
    );
    const sessionRow = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(Number(sInfo.lastInsertRowid)) as ChatSessionRow;
    const mInfo = db
      .prepare(
        "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, attachments_json) VALUES (?, 'user', 'message', ?, 'pending', ?)",
      )
      .run(sessionRow.id, content, attachmentsJson);
    const messageRow = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(mInfo.lastInsertRowid)) as ChatMessageRow;
    return { session: sessionRow, message: messageRow };
  })();
  const prompt = buildChatTurnPrompt(db, session, content, project, refs.attachments);
  return {
    ok: true,
    session,
    message,
    dispatch: { agentId, frame: buildAssignFrame(session, message, prompt, project, undefined, refs.attachments) },
  };
}

/** 会话关闭（人工弃置，历史只读）：会话页显式结束路径专用（T-β 起建任务不再关闭会话——
 *  会话转为任务伴随频道保持 active；closed 无转化入口）。
 *  绑定守卫在路由层（非终态任务绑定 → 409 chat_session_bound，先处理任务） */
export function closeChatSession(db: Database.Database, chatSessionId: number): void {
  db.prepare("UPDATE chat_sessions SET status = 'closed', updated_at = datetime('now') WHERE id = ? AND status = 'active'").run(chatSessionId);
}

/** 会话转化归档（T-β）：任务终态（done/failed，含僵尸处置 failed 路径）收尾调用——
 *  active → converted（伴随频道归档：只读+「接续任务」入口）。仅 active 行生效
 *  （closed 人工弃置不复活；converted 幂等；未绑定会话 null 直接跳过——天然保持 active） */
export function convertChatSession(db: Database.Database, chatSessionId: number | null): void {
  if (chatSessionId === null) return;
  db.prepare("UPDATE chat_sessions SET status = 'converted', updated_at = datetime('now') WHERE id = ? AND status = 'active'").run(chatSessionId);
}

/** 会话软解绑回 active（T-β）：任务取消（含取消并回滚/强制升级取消）收尾调用——
 *  converted → active（会话释放：可聊、可改需求再转化；任务行保留 chat_session_id 引用，
 *  重排队时据其恢复绑定）。正常伴随期会话本就 active，此调用为防御性收尾
 *  （守卫完备下不可达：converted 会话的绑定任务必已终态、不可取消） */
export function reactivateChatSession(db: Database.Database, chatSessionId: number | null): void {
  if (chatSessionId === null) return;
  db.prepare("UPDATE chat_sessions SET status = 'active', updated_at = datetime('now') WHERE id = ? AND status = 'converted'").run(chatSessionId);
}

/** 会话有进行中回合（pending 消息，先懒过期消解超时）判定——转化建任务的「稍候」守卫
 *  （busy 回合拒绝，与 summarize 同语义）与 DELETE 绑定检查共用 */
export function hasActivePendingTurn(db: Database.Database, chatSessionId: number): boolean {
  expireStaleChatTurns(db, chatSessionId);
  const n = (db
    .prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND status = 'pending'")
    .get(chatSessionId) as { n: number }).n;
  return n > 0;
}

/** 会话非终态绑定任务计数（T-β 占用判定）：chat_session_id 指向该会话且状态非终止态
 *  （pending/assigned/running/waiting_confirm/interrupted）的任务行数——伴随之源：
 *  转化建任务（0 才可转化）、DELETE 结束守卫（>0 拒 409 chat_session_bound）、
 *  重排队恢复绑定判据（0 才可恢复）。
 *  excludeTaskId：重排队路径排除任务自身（cancelled/interrupted 自身不计占用——
 *  「未被其他任务占用」语义），其余调用点不传（其他 interrupted 任务仍算占用） */
export function countActiveBoundTasks(db: Database.Database, chatSessionId: number, excludeTaskId?: number): number {
  const TERMINAL_SQL = "status NOT IN ('done','failed','cancelled')";
  if (excludeTaskId === undefined) {
    return (db
      .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE chat_session_id = ? AND ${TERMINAL_SQL}`)
      .get(chatSessionId) as { n: number }).n;
  }
  return (db
    .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE chat_session_id = ? AND id != ? AND ${TERMINAL_SQL}`)
    .get(chatSessionId, excludeTaskId) as { n: number }).n;
}

/* ---------- 会话列表（T-63 会话中心：按项目浏览历史会话） ---------- */

/** 列表行形状（会话列 + 相关子查询聚合的 preview / message_count / 绑定任务引用） */
interface SessionListRow {
  id: number;
  project_id: number;
  status: string;
  summary_json: string | null;
  preview: string | null;
  message_count: number;
  bound_public_id: string | null;
  bound_status: string | null;
  created_at: string;
  updated_at: string;
}

/** preview 单行化 + 截断（多行消息压成一行，超 CHAT_SESSION_PREVIEW_MAX 省略号收尾） */
function previewOf(content: string | null): string | null {
  if (content === null) return null;
  const oneLine = content.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= CHAT_SESSION_PREVIEW_MAX) return oneLine || null;
  return `${oneLine.slice(0, CHAT_SESSION_PREVIEW_MAX - 1)}…`;
}

/**
 * 会话列表（属主全部会话；可选按项目/状态过滤）：active 优先 + updated_at 倒序，
 * 上限 CHAT_SESSION_LIST_LIMIT。preview = 最近一条对话消息（kind=message）单行截断；
 * message_count = 对话消息条数（元回合不计）；task = 绑定任务引用（T-β 互链：converted
 * 徽章/接续入口 + active 伴随标识）。
 * （T-α 起 24h 懒回收已移除：空会话不再产生，其防孤儿使命消失；CHAT_SESSION_CAP 兜底）
 */
export function listChatSessionsForUser(
  db: Database.Database,
  userId: number,
  opts: { projectId?: number; status?: ChatSessionStatus } = {},
): ChatSessionListItemDTO[] {
  const conds = ['s.user_id = ?'];
  const params: unknown[] = [userId];
  if (opts.projectId !== undefined) {
    conds.push('s.project_id = ?');
    params.push(opts.projectId);
  }
  if (opts.status !== undefined) {
    conds.push('s.status = ?');
    params.push(opts.status);
  }
  const rows = db
    .prepare(
      `SELECT s.id, s.project_id, s.status, s.summary_json, s.created_at, s.updated_at,
        (SELECT m.content FROM chat_messages m WHERE m.chat_session_id = s.id AND m.kind = 'message' ORDER BY m.id DESC LIMIT 1) AS preview,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_session_id = s.id AND m.kind = 'message') AS message_count,
        (SELECT t.public_id FROM tasks t WHERE t.chat_session_id = s.id ORDER BY t.id DESC LIMIT 1) AS bound_public_id,
        (SELECT t2.status FROM tasks t2 WHERE t2.chat_session_id = s.id ORDER BY t2.id DESC LIMIT 1) AS bound_status
       FROM chat_sessions s
       WHERE ${conds.join(' AND ')}
       ORDER BY CASE s.status WHEN 'active' THEN 0 ELSE 1 END, s.updated_at DESC, s.id DESC
       LIMIT ${CHAT_SESSION_LIST_LIMIT}`,
    )
    .all(...params) as SessionListRow[];
  return rows.map((r) => ({
    id: r.id,
    project_id: r.project_id,
    status: r.status as ChatSessionListItemDTO['status'],
    summary: r.summary_json ? parseSummaryJson(r.summary_json) : null,
    task: r.bound_public_id !== null && r.bound_status !== null
      ? { public_id: r.bound_public_id, status: r.bound_status as ChatSessionTaskRef['status'] }
      : null,
    preview: previewOf(r.preview),
    message_count: r.message_count,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

/** 项目内在线 Agent（聊天派发目标；连接存活由路由层经 wsHub.agentConnected 复核） */
export function findOnlineChatAgent(db: Database.Database, projectId: number, userId: number): number | null {
  const row = db
    .prepare("SELECT id FROM agents WHERE project_id = ? AND user_id = ? AND status = 'online' ORDER BY id LIMIT 1")
    .get(projectId, userId) as { id: number } | undefined;
  return row?.id ?? null;
}

/* ---------- 懒过期（Hub 无定时器：读取/新发时把超时 pending 回合置 failed） ---------- */

export function expireStaleChatTurns(db: Database.Database, sessionId: number): number {
  const info = db
    .prepare(
      "UPDATE chat_messages SET status = 'failed', error = 'timeout' WHERE chat_session_id = ? AND status = 'pending' AND created_at < datetime('now', ?)",
    )
    .run(sessionId, `-${CHAT_EXPIRE_S} seconds`);
  return info.changes;
}

/* ---------- 消息读取 / 发送 / 总结 ---------- */

/** 会话详情 + 全量消息（轮询主读路径；先懒过期再读，状态始终一致） */
export function listChatSessionForUser(
  db: Database.Database,
  userId: number,
  sessionId: number,
): ChatServiceResult<{ session: ChatSessionRow; messages: ChatMessageRow[]; last_id: number | null }> {
  const session = getChatSessionRow(db, sessionId, userId);
  if (!session) return { ok: false, code: 'not_found' };
  expireStaleChatTurns(db, session.id);
  const messages = db
    .prepare('SELECT * FROM chat_messages WHERE chat_session_id = ? ORDER BY id ASC LIMIT 1000')
    .all(session.id) as ChatMessageRow[];
  const last = messages[messages.length - 1];
  return { ok: true, session: db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(session.id) as ChatSessionRow, messages, last_id: last?.id ?? null };
}

/**
 * 会话可发起新回合的前置校验（无 pending / 消息上限）；返回错误码或 null。
 * 仅 active 会话可发起回合（发消息与 summarize 同守卫）：converted（已转化归档）/
 * closed（人工弃置）均只读 → session_closed；pending 未消 → turn_in_progress
 * （T-β 修订：closed 放行已收回——转化通道统一走「转为任务」建任务，不再依赖总结旧产物）。
 */
function chatTurnGuard(db: Database.Database, session: ChatSessionRow): string | null {
  if (session.status !== 'active') return 'session_closed';
  const pending = db
    .prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND status = 'pending'")
    .get(session.id) as { n: number };
  if (pending.n > 0) return 'turn_in_progress';
  const count = (db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ?').get(session.id) as { n: number }).n;
  if (count >= CHAT_MESSAGE_CAP) return 'message_cap';
  return null;
}

function buildAssignFrame(
  session: ChatSessionRow,
  messageRow: ChatMessageRow,
  prompt: string,
  project: ProjectRow | null,
  resume: string | undefined,
  images?: ChatImageAttachment[],
): ChatDispatch['frame'] {
  return {
    type: 'chat_assign',
    chat_id: session.id,
    message_id: messageRow.id,
    prompt,
    workdir: project?.repo_path ?? '',
    ...(resume ? { session_id: resume } : {}),
    timeout_s: CHAT_TIMEOUT_S,
    // 图片元数据下发（仅元数据不内联 base64——绕开 1MB WS 帧上限；Agent 按 id 拉取）
    ...(images && images.length > 0 ? { images } : {}),
  };
}

/** 完整转存：收集聊天会话消息引用的图片 id 集合（按消息序去重；上限与任务 image_ids
 *  schema max=20 对齐——「从对话生成」建任务时随任务附件一并转存为 screenshot 产物） */
export function collectChatImageIds(db: Database.Database, chatSessionId: number, limit = 20): number[] {
  const rows = db
    .prepare('SELECT attachments_json FROM chat_messages WHERE chat_session_id = ? AND attachments_json IS NOT NULL ORDER BY id ASC')
    .all(chatSessionId) as Array<{ attachments_json: string }>;
  const ids: number[] = [];
  for (const r of rows) {
    for (const att of parseChatAttachments(r.attachments_json)) {
      if (!ids.includes(att.id)) ids.push(att.id);
      if (ids.length >= limit) return ids;
    }
  }
  return ids;
}

/** 聊天消息图片引用校验（POST 前置于落库）：去重后逐个归属校验（uploads.user_id；
 *  不存在/他人 → upload_not_found=404 语义）+ 单张大小上限（CHAT_IMAGE_MAX_BYTES → image_too_large=400）。
 *  返回元数据数组（落 attachments_json + chat_assign.images 同源）或错误码 */
export function resolveChatImageRefs(
  db: Database.Database,
  userId: number,
  imageIds: readonly number[],
): { ok: true; attachments: ChatImageAttachment[] } | { ok: false; code: 'upload_not_found' | 'image_too_large' } {
  const ids = [...new Set(imageIds)];
  if (ids.length > CHAT_IMAGE_MAX_PER_MSG) return { ok: false, code: 'image_too_large' };
  const attachments: ChatImageAttachment[] = [];
  for (const id of ids) {
    const up = db.prepare('SELECT * FROM uploads WHERE id = ? AND user_id = ?').get(id, userId) as UploadRow | undefined;
    if (!up) return { ok: false, code: 'upload_not_found' };
    if (up.size > CHAT_IMAGE_MAX_BYTES) return { ok: false, code: 'image_too_large' };
    attachments.push({ id: up.id, filename: up.filename, mime_type: up.mime_type, size: up.size });
  }
  return { ok: true, attachments };
}

/** 用户消息：落 pending 行 → 组 prompt（首轮烘角色块；带图时烘【附带图片】说明）→ 返回派发意图。
 *  imageIds 可选（≤3，POST /api/uploads 预上传 id）：归属/大小校验见 resolveChatImageRefs */
export function postChatMessageForUser(
  db: Database.Database,
  userId: number,
  sessionId: number,
  content: string,
  agentId: number,
  imageIds?: number[],
): ChatServiceResult<{ message: ChatMessageRow; dispatch: ChatDispatch }> {
  const session = getChatSessionRow(db, sessionId, userId);
  if (!session) return { ok: false, code: 'not_found' };
  expireStaleChatTurns(db, session.id);
  const guard = chatTurnGuard(db, session);
  if (guard) return { ok: false, code: guard };
  // 图片引用先校验（归属 404 / 超限与大小 400），避免消息已落库而图片半途失败
  const refs = imageIds && imageIds.length > 0 ? resolveChatImageRefs(db, userId, imageIds) : { ok: true as const, attachments: [] };
  if (!refs.ok) return { ok: false, code: refs.code };
  // 项目必在（chat_sessions.project_id FK ON DELETE CASCADE：项目删除即级联删会话，无悬空路径）
  const project = getProject(db, session.project_id, userId);
  const attachmentsJson = refs.attachments.length > 0 ? JSON.stringify(refs.attachments) : null;
  const info = db
    .prepare(
      "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, attachments_json) VALUES (?, 'user', 'message', ?, 'pending', ?)",
    )
    .run(session.id, content, attachmentsJson);
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatMessageRow;
  const prompt = buildChatTurnPrompt(db, session, content, project, refs.attachments);
  return {
    ok: true,
    message: row,
    dispatch: {
      agentId,
      frame: buildAssignFrame(session, row, prompt, project, session.session_id ?? undefined, refs.attachments),
    },
  };
}

/** 「从对话生成」：落 summarize_request 元回合并返回派发意图（转写直入 prompt，不依赖 resume）。
 *  T-β：仅 active 会话放行（有进行中回合 → turn_in_progress 提示稍候）；converted（已转化归档）/
 *  closed（人工弃置）不再放行——closed 会话无转化入口，converted 的接续走源任务摘要通道 */
export function requestChatSummaryForUser(
  db: Database.Database,
  userId: number,
  sessionId: number,
  agentId: number,
): ChatServiceResult<{ message: ChatMessageRow; dispatch: ChatDispatch }> {
  const session = getChatSessionRow(db, sessionId, userId);
  if (!session) return { ok: false, code: 'not_found' };
  expireStaleChatTurns(db, session.id);
  const guard = chatTurnGuard(db, session);
  if (guard) return { ok: false, code: guard };
  const hasUserMsg = (db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND role = 'user'").get(session.id) as { n: number }).n;
  if (hasUserMsg === 0) return { ok: false, code: 'no_messages' };
  const project = getProject(db, session.project_id, userId);
  const info = db
    .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'system', 'summarize_request', '', 'pending')")
    .run(session.id);
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatMessageRow;
  // 总结为独立新会话执行（不 resume 聊天会话）：转写块自带全部上下文，CLI 会话丢失不失真
  return {
    ok: true,
    message: row,
    dispatch: { agentId, frame: buildAssignFrame(session, row, buildSummarizePrompt(db, session), project, undefined) },
  };
}

/* ---------- prompt 组装 ---------- */

/** 源任务上下文块（接续场景首轮烘入）：编号/标题/描述/结果摘要/状态；描述与结果摘要按
 *  SOURCE_CONTEXT_FIELD_MAX 截断，缺失字段省略对应行（源任务未跑过则无结果摘要属正常） */
function buildSourceTaskContextBlock(source: TaskRow): string {
  const lines = ['【源任务上下文 · 自动生成】', `- 编号：${source.public_id}`, `- 标题：${source.title}`];
  const description = source.description?.trim();
  if (description) lines.push(`- 描述：${description.slice(0, SOURCE_CONTEXT_FIELD_MAX)}`);
  const resultSummary = source.result_summary?.trim();
  if (resultSummary) lines.push(`- 结果摘要：${resultSummary.slice(0, SOURCE_CONTEXT_FIELD_MAX)}`);
  lines.push(`- 状态：${source.status}`);
  return lines.join('\n');
}

/** 【附带图片】说明块（本轮消息带图时烘入 prompt）：告知张数与文件名，指向执行侧 prepend 的
 *  【参考图片】本地路径块（agent chat-runner 下载 chat_assign.images 后拼接），要求逐一 Read 查看 */
function buildImageNoteBlock(attachments: readonly ChatImageAttachment[]): string | null {
  if (attachments.length === 0) return null;
  const names = attachments.map((a) => a.filename).join('、');
  return `【附带图片】本条消息附有用户上传的 ${attachments.length} 张图片（${names}）。执行侧已下载到本地路径（见 prompt 开头【参考图片】块），请用 Read 工具逐张查看后再回复；图片是需求讨论的重要依据，回复须结合图片内容。`;
}

/** 首轮烘角色块（需求沟通助手职责与约束）；后续轮次直发用户消息（resume 会话已含上下文；
 *  带图轮次仍 prepend【附带图片】说明——resume 会话不含本轮新图信息）。
 *  接续场景（session.source_task_id 非空且源任务在库）：角色块改「创建接续任务（接续自 T-n『标题』）」
 *  并烘入【源任务上下文】块——Agent 首轮即掌握源任务信息；悬空 id（任务已不存在）防御性回落普通块 */
export function buildChatTurnPrompt(
  db: Database.Database,
  session: ChatSessionRow,
  content: string,
  project: ProjectRow | null,
  attachments: readonly ChatImageAttachment[] = [],
): string {
  const imageNote = buildImageNoteBlock(attachments);
  if (session.session_id) return imageNote ? `${imageNote}\n\n${content}` : content;
  const projectName = project?.name ?? `#${session.project_id}`;
  const source = session.source_task_id !== null ? getTask(db, session.source_task_id, session.user_id) : null;
  const roleLine = source
    ? `你是 TaskRelay 的需求沟通助手。用户正在为项目「${projectName}」创建接续任务（接续自 ${source.public_id}「${source.title}」），需求尚不明确，希望通过对话明确需求、确认方案。`
    : `你是 TaskRelay 的需求沟通助手。用户正在为项目「${projectName}」创建新任务，需求尚不明确，希望通过对话明确需求、确认方案。`;
  const parts = ['【需求沟通 · 平台自动追加】', roleLine];
  if (source) parts.push('', buildSourceTaskContextBlock(source));
  parts.push(
    '要求：',
    '1. 用简体中文简洁回复（一般 ≤300 字），聚焦澄清需求：信息不足时提出关键问题（一次最多 2-3 个），并给出你的建议方案；',
    '2. 可以阅读项目代码辅助判断可行性，但不要修改任何文件、不要执行 git 提交；',
    '3. 不要输出 TASK_RELAY_FILE / TASK_RELAY_ASK 等平台标记行（本通道为纯对话）；',
    '4. 当需求足够明确时，主动给出方案要点总结（目标/范围/验收标准），供用户确认后创建任务。',
    '5. 需要对比多个方案或说明布局/结构时，可用 ```svg 围栏代码块输出简单线框示意图（前端会将其渲染为图片；线框级即可，注明方案名与关键区块，不必追求视觉精细）；其中确定为最终方案的定稿图改用 ```svg final 围栏标注（可多张，前端显示「定稿」徽章）——「从对话生成」建任务时全部 svg 围栏会转存为任务附件，仅 ```svg final 定稿图会标识为验收样例并烘入任务验收标准，探索/对比稿保持普通 ```svg 围栏。',
  );
  if (imageNote) parts.push('', imageNote);
  parts.push('', '【用户消息】', content);
  return parts.join('\n');
}

/** 转写行格式化：文本 + 图片注记（带图消息标注文件名，纯图消息不再为空行——总结/沟通记录不失真） */
function formatTranscriptLine(role: string, content: string, attachments: readonly ChatImageAttachment[]): string {
  const who = role === 'user' ? '用户' : 'Agent';
  if (attachments.length === 0) return `[${who}] ${content}`;
  const note = `（附图片：${attachments.map((a) => a.filename).join('、')}）`;
  const text = content.trim();
  return text ? `[${who}] ${text} ${note}` : `[${who}] ${note}`;
}

/** 总结回合 prompt：对话转写（最近 N 条）+ 结构化 JSON 输出指令 */
export function buildSummarizePrompt(db: Database.Database, session: ChatSessionRow): string {
  const rows = db
    .prepare(
      "SELECT role, content, attachments_json FROM chat_messages WHERE chat_session_id = ? AND kind = 'message' ORDER BY id DESC LIMIT ?",
    )
    .all(session.id, CHAT_SUMMARY_TRANSCRIPT_MESSAGES) as Array<{ role: string; content: string; attachments_json: string | null }>;
  const transcript = rows
    .reverse()
    .map((r) => formatTranscriptLine(r.role, r.content.slice(0, CHAT_SUMMARY_TRANSCRIPT_MSG_MAX), parseChatAttachments(r.attachments_json)))
    .join('\n');
  return [
    '【对话总结 · 平台自动追加】',
    '以下是一次创建任务前的需求沟通对话记录。请总结对话内容，生成新任务的标题与描述。',
    '要求：',
    '1. 只输出一个 JSON 对象（不要代码围栏、不要任何多余文字）：{"title": "<一句话标题>", "description": "<工作内容描述>"}',
    '2. 用简体中文；title 简明扼要（≤100 字）；description 涵盖已确认的目标、方案要点、范围与验收标准（可用列表，≤2000 字）；',
    '3. 不要输出 TASK_RELAY_FILE / TASK_RELAY_ASK 等平台标记行。',
    '',
    '【对话记录】',
    transcript,
  ].join('\n');
}

/* ---------- 总结产物解析 ---------- */

/** 从 Agent 回复解析 {"title","description"}：纯 JSON → ```json 围栏 → 首个花括号段三级兜底；形状不合返回 null */
export function parseSummaryJson(text: string): { title: string; description: string } | null {
  const candidates: string[] = [text.trim()];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const braceStart = text.indexOf('{');
  const braceEnd = text.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) candidates.push(text.slice(braceStart, braceEnd + 1));
  for (const cand of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cand);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const obj = parsed as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    const description = typeof obj.description === 'string' ? obj.description : '';
    if (!title || title.length > SUMMARY_TITLE_MAX) continue;
    if (description.length > TEXT_MAX) continue;
    return { title, description };
  }
  return null;
}

/* ---------- Agent 回合回传（gateway chat_reply/chat_fail 调用） ---------- */

/** 回合归属校验：会话属主/项目须与回传 Agent 一致（防跨 agent 串话）。
 *  会话缺失/归属不符 → 'not_found'；会话归属正确但回合已消解（重复/迟到回传）→ 'stale'（gateway 降为 info 日志） */
function ownedPendingTurn(
  db: Database.Database,
  chatId: number,
  messageId: number,
  agentUserId: number,
  agentProjectId: number,
): { ok: true; session: ChatSessionRow; turn: ChatMessageRow } | { ok: false; code: 'not_found' | 'stale' } {
  const session = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(chatId) as ChatSessionRow | undefined;
  if (!session || session.user_id !== agentUserId || session.project_id !== agentProjectId) return { ok: false, code: 'not_found' };
  const turn = db
    .prepare('SELECT * FROM chat_messages WHERE id = ? AND chat_session_id = ? AND status = ?')
    .get(messageId, chatId, 'pending') as ChatMessageRow | undefined;
  if (!turn) return { ok: false, code: 'stale' };
  return { ok: true, session, turn };
}

/** chat_reply：常规回合 → 落 agent 消息 + 会话 session_id 接续；总结回合 → 解析产物落 summary_json（解析失败置 failed）。
 *  返回落库消息行（gateway 据此推 chat.event）：成功=summary/agent 新行；解析失败=failed 请求行 */
export function handleChatReply(
  db: Database.Database,
  frame: { chat_id: number; message_id: number; session_id: string; result: string },
  agentUserId: number,
  agentProjectId: number,
): ChatServiceResult<{ message: ChatMessageRow }> {
  const owned = ownedPendingTurn(db, frame.chat_id, frame.message_id, agentUserId, agentProjectId);
  if (!owned.ok) return { ok: false, code: owned.code };
  const { session, turn } = owned;
  if (turn.kind === 'summarize_request') {
    const summary = parseSummaryJson(frame.result);
    let settledId = 0;
    db.transaction(() => {
      if (summary) {
        const info = db
          .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'system', 'summary', ?, 'replied')")
          .run(session.id, frame.result);
        settledId = Number(info.lastInsertRowid);
        db.prepare("UPDATE chat_messages SET status = 'replied' WHERE id = ?").run(turn.id);
        // updated_at 统一 SQL datetime('now')（与表默认格式一致，避免 ISO/空格两种格式混存）
        db.prepare("UPDATE chat_sessions SET summary_json = ?, updated_at = datetime('now') WHERE id = ?").run(
          JSON.stringify(summary),
          session.id,
        );
      } else {
        // 解析失败：请求行置 failed（UI 显示错误可重试）；不写 summary_json（保留上次成功产物）
        db.prepare("UPDATE chat_messages SET status = 'failed', error = 'parse_failed' WHERE id = ?").run(turn.id);
        settledId = turn.id;
      }
    })();
    // settledId 两分支均已指向载荷行：成功=新 summary 行；解析失败=failed 请求行
    const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(settledId) as ChatMessageRow;
    return { ok: true, message };
  }
  let agentRowId = 0;
  db.transaction(() => {
    const info = db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'agent', 'message', ?, 'replied')")
      .run(session.id, frame.result);
    agentRowId = Number(info.lastInsertRowid);
    db.prepare("UPDATE chat_messages SET status = 'replied' WHERE id = ?").run(turn.id);
    // session_id 接续：下一轮 chat_assign 携带 → Agent resume 同一 CLI 会话（多轮上下文）
    db.prepare("UPDATE chat_sessions SET session_id = ?, updated_at = datetime('now') WHERE id = ?").run(frame.session_id, session.id);
  })();
  const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(agentRowId) as ChatMessageRow;
  return { ok: true, message };
}


/** chat_fail：pending 回合置 failed（error=reason[:detail]）；常规回合 executor_error 清空 session_id
 *  （resume 失败自愈启发式：死会话不再卡死后续轮次；总结回合不依赖 resume 无需清理）。
 *  返回 failed 回合行（gateway 据此推 chat.event） */
export function handleChatFail(
  db: Database.Database,
  frame: { chat_id: number; message_id: number; reason: string; detail?: string },
  agentUserId: number,
  agentProjectId: number,
): ChatServiceResult<{ message: ChatMessageRow }> {
  const owned = ownedPendingTurn(db, frame.chat_id, frame.message_id, agentUserId, agentProjectId);
  if (!owned.ok) return { ok: false, code: owned.code };
  const { session, turn } = owned;
  const error = frame.detail ? `${frame.reason}: ${frame.detail}` : frame.reason;
  db.transaction(() => {
    db.prepare("UPDATE chat_messages SET status = 'failed', error = ? WHERE id = ?").run(error, turn.id);
    if (frame.reason === 'executor_error' && turn.kind === 'message') {
      db.prepare('UPDATE chat_sessions SET session_id = NULL, updated_at = datetime(\'now\') WHERE id = ?').run(session.id);
    }
  })();
  const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(turn.id) as ChatMessageRow;
  return { ok: true, message };
}

/* ---------- assign prompt 烘入（task-service.buildAssignPrompt 调用） ---------- */

/** 需求沟通记录块：总结（如有）+ 最近 N 条对话（每条截断；带图消息注记文件名——图片已完整
 *  转存为任务附件，执行 Agent 经 assign 帧 attachments 直接可见）；无会话/无消息 → null */
export function buildChatContextBlock(db: Database.Database, chatSessionId: number | null, userId: number): string | null {
  if (chatSessionId === null) return null;
  const session = getChatSessionRow(db, chatSessionId, userId);
  if (!session) return null;
  const rows = db
    .prepare(
      "SELECT role, content, attachments_json FROM chat_messages WHERE chat_session_id = ? AND kind = 'message' ORDER BY id DESC LIMIT ?",
    )
    .all(session.id, CHAT_CONTEXT_MAX_MESSAGES) as Array<{ role: string; content: string; attachments_json: string | null }>;
  const summary = session.summary_json ? parseSummaryJson(session.summary_json) : null;
  if (rows.length === 0 && !summary) return null;
  const parts: string[] = ['【需求沟通记录 · 自动生成】', '本任务创建前与 Agent 的需求沟通（方案以上方任务描述为准，以下为对话细节供参考）：'];
  if (summary) {
    parts.push(`【沟通总结】${summary.title}`);
    if (summary.description) parts.push(summary.description.slice(0, SUMMARY_DESCRIPTION_MAX));
  }
  if (rows.length > 0) {
    for (const r of rows.reverse()) {
      const line = formatTranscriptLine(r.role, r.content.slice(0, CHAT_CONTEXT_MSG_MAX), parseChatAttachments(r.attachments_json));
      parts.push(`- ${line}`);
    }
  }
  return parts.join('\n');
}