import type Database from 'better-sqlite3';
import {
  CHAT_CONTEXT_MAX_MESSAGES,
  CHAT_CONTEXT_MSG_MAX,
  CHAT_EXPIRE_S,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_PER_MSG,
  CHAT_INJECT_VERDICTS,
  CHAT_MESSAGE_CAP,
  CHAT_PROGRESS_MAX_PER_TASK,
  CHAT_SESSION_CAP,
  CHAT_SEARCH_SNIPPET_MAX,
  CHAT_SESSION_LIST_LIMIT,
  CHAT_SESSION_PREVIEW_MAX,
  CHAT_SUMMARY_TRANSCRIPT_MESSAGES,
  CHAT_SUMMARY_TRANSCRIPT_MSG_MAX,
  CHAT_TIMEOUT_S,
  TASK_INJECT_PENDING_MAX,
  WAITING_REMIND_MARKER,
  parseSummaryJson,
  isTerminal,
  stripAskMarkerLines,
  type ChatImageAttachment,
  type ChatInjectVerdict,
  type ChatMessageDTO,
  type ChatMilestone,
  type ChatSessionDTO,
  type ChatSessionListItemDTO,
  type ChatSessionStatus,
  type ChatSessionTaskRef,
  type TaskStatus,
} from '@taskrelay/shared';
import { getAgentById, getProject, getTask, getTaskByPublicId, getTaskChain, insertMessage } from '../db/repositories.js';
import { chatAssignWorkdir } from './workdir.js';
import { parseCaps } from './upgrade-service.js';
import type { AgentRow, ChatMessageRow, ChatSessionRow, ProjectRow, TaskRow, UploadRow } from '../db/types.js';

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

/**
 * 会话绑定任务链（T-120 谱系追溯）：数据源 = **绑定任务的 followup_of 谱系**——复用详情页
 * 链条 getTaskChain 语义（祖先 → 绑定任务 → 后代，含分支 fan-out）。
 * 会话绑定是排他的（接续接管时 createTask 清空旧任务 chat_session_id），按会话绑定取任务恒
 * ≤1（旧实现「同会话双绑定」脱离真实流程）；谱系活在 tasks.followup_of 上——祖先未绑定本会话
 * 但引用在，仍可追溯，正是「接续会话继承同一谱系」的语义。链尾=最新绑定（与 boundTaskRefOf 一致）。
 * 无绑定任务 → 空数组。会话头接续链条渲染（当前高亮/历史可点）数据源。
 */
export function chatSessionTaskChain(db: Database.Database, sessionId: number): ChatSessionTaskRef[] {
  // 绑定任务 = chat_session_id 指向本会话的 id 最大行（latest-by-id，与 boundTaskRefOf 同引用）
  const bound = db
    .prepare('SELECT * FROM tasks WHERE chat_session_id = ? ORDER BY id DESC LIMIT 1')
    .get(sessionId) as TaskRow | undefined;
  if (bound === undefined) return [];
  return getTaskChain(db, bound).map((n) => ({ public_id: n.public_id, status: n.status }));
}

/** 会话行 → DTO（含绑定任务引用与绑定链；db 由调用方传入——路由层单例 req.server.db） */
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
    task_chain: chatSessionTaskChain(db, row.id),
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
    milestone: (row.milestone as ChatMessageDTO['milestone']) ?? null,
    inject_state: (row.inject_state as ChatMessageDTO['inject_state']) ?? null,
    verdict: parseVerdictJson(row.verdict_json),
    tool: null, // 持久化行恒 null（tool 仅 chat.event 下行的 tool_activity 合成行携带，T-102）
    options_json: row.options_json ?? null, // T-116：question 行携选项数组 JSON，其余 null
    task_public_id: row.task_public_id ?? null, // T-127：进度行归属任务编号（历史旧行 null）
    edited_at: row.edited_at ?? null, // T-137：编辑重发标记（未编辑/非用户行 null）
    created_at: row.created_at,
  };
}

/** verdict_json 防御性解析（损坏/形状不合 → null，不让历史读取失败；与 parseChatAttachments 同哲学） */
export function parseVerdictJson(json: string | null): ChatInjectVerdict | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (
      typeof parsed.verdict === 'string' &&
      (CHAT_INJECT_VERDICTS as readonly string[]).includes(parsed.verdict) &&
      typeof parsed.reason === 'string'
    ) {
      return {
        verdict: parsed.verdict as ChatInjectVerdict['verdict'],
        reason: parsed.reason,
        ...(typeof parsed.suggestion === 'string' ? { suggestion: parsed.suggestion } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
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
  agentId?: number | null,
): ChatServiceResult<{ session: ChatSessionRow }> {
  const guards = chatSessionCreateGuards(db, userId, projectId, followupOf);
  if (!guards.ok) return guards;
  const info = db.prepare('INSERT INTO chat_sessions (user_id, project_id, source_task_id, agent_id) VALUES (?, ?, ?, ?)').run(
    userId,
    projectId,
    guards.sourceTaskId,
    agentId ?? null,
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
    // 绑定落库（T-135）：创建即派发——agent_id = 实际派发 Agent（指定在线 = 指定；指定离线 = 回退值）
    const sInfo = db
      .prepare('INSERT INTO chat_sessions (user_id, project_id, source_task_id, agent_id) VALUES (?, ?, ?, ?)')
      .run(userId, projectId, guards.sourceTaskId, agentId);
    const sessionRow = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(Number(sInfo.lastInsertRowid)) as ChatSessionRow;
    const mInfo = db
      .prepare(
        "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, attachments_json) VALUES (?, 'user', 'message', ?, 'pending', ?)",
      )
      .run(sessionRow.id, content, attachmentsJson);
    const messageRow = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(mInfo.lastInsertRowid)) as ChatMessageRow;
    advanceReadCursor(db, sessionRow.id, messageRow.id); // 首条消息即已读（T-115：用户自发消息不计未读）
    return { session: sessionRow, message: messageRow };
  })();
  const prompt = buildChatTurnPrompt(db, session, content, project, refs.attachments);
  return {
    ok: true,
    session,
    message,
    dispatch: { agentId, frame: buildAssignFrame(session, message, prompt, project, getAgentById(db, agentId), undefined, refs.attachments) },
  };
}

/** 会话关闭（人工弃置，历史只读）：会话页显式结束路径专用（T-β 起建任务不再关闭会话——
 *  会话转为任务伴随频道保持 active；closed 无转化入口）。
 *  绑定守卫在路由层（非终态任务绑定 → 409 chat_session_bound，先处理任务） */
export function closeChatSession(db: Database.Database, chatSessionId: number): void {
  db.prepare("UPDATE chat_sessions SET status = 'closed', updated_at = datetime('now') WHERE id = ? AND status = 'active'").run(chatSessionId);
}

/**
 * 复活会话并携首条消息原子完成（T-80 接续复活）：converted 会话发起接续任务时，首条消息
 * 发出即 converted → active + 落首条 pending 消息 + 派发 chat_assign（单事务，任一步校验
 * 失败不落库不复活）。仅 converted 放行（active 会话直接走消息端点；closed 人工弃置不复活
 * ——与建任务四校验「closed 不复活」不变量同源）；违规 → session_not_active。
 * 复活≠绑定：绑定发生在接续任务创建时（task-service），此处会话回 active 未绑定——
 * 用户放弃建任务也无损（会话可在会话中心找回续聊，对齐 T-α 草稿态语义）。
 * CLI 会话接续：复活后 session.session_id 仍在 → chat_assign 携 resume（沟通上下文无缝衔接）；
 * 已丢失则 prompt 全量转写兜底（buildChatTurnPrompt 首轮角色块语义，不依赖 CLI 会话存活）。
 */
export function reviveChatSessionWithFirstMessageForUser(
  db: Database.Database,
  userId: number,
  sessionId: number,
  content: string,
  agentId: number,
  opts: { imageIds?: number[] } = {},
): ChatServiceResult<{ session: ChatSessionRow; message: ChatMessageRow; dispatch: ChatDispatch }> {
  const row = getChatSessionRow(db, sessionId, userId);
  if (!row) return { ok: false, code: 'not_found' };
  if (row.status !== 'converted') return { ok: false, code: 'session_not_active' };
  const imageIds = opts.imageIds ?? [];
  if (content.trim() === '' && imageIds.length === 0) return { ok: false, code: 'invalid_request' };
  const refs = imageIds.length > 0 ? resolveChatImageRefs(db, userId, imageIds) : { ok: true as const, attachments: [] as ChatImageAttachment[] };
  if (!refs.ok) return { ok: false, code: refs.code };
  // 项目必在（FK CASCADE 同消息路径）；回合守卫先于复活（懒过期消解超时 pending 后：
  // 仍有进行中回合 → turn_in_progress 稍候；消息达上限 → message_cap；全部前置通过才迁移）
  const project = getProject(db, row.project_id, userId);
  expireStaleChatTurns(db, row.id);
  const pending = (db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND status = 'pending'").get(row.id) as { n: number }).n;
  if (pending > 0) return { ok: false, code: 'turn_in_progress' };
  const cap = (db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ?').get(row.id) as { n: number }).n;
  if (cap >= CHAT_MESSAGE_CAP) return { ok: false, code: 'message_cap' };
  const attachmentsJson = refs.attachments.length > 0 ? JSON.stringify(refs.attachments) : null;
  const { session: sessionRow, message: messageRow } = db.transaction(() => {
    // 绑定随派发更新（T-135）：复活派发 Agent 即新绑定（指定离线回退场景绑定同步落库）
    db.prepare(
      "UPDATE chat_sessions SET status = 'active', agent_id = ?, updated_at = datetime('now') WHERE id = ? AND status = 'converted'",
    ).run(agentId, row.id);
    const s = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(row.id) as ChatSessionRow;
    const mInfo = db
      .prepare(
        "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, attachments_json) VALUES (?, 'user', 'message', ?, 'pending', ?)",
      )
      .run(row.id, content, attachmentsJson);
    const m = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(mInfo.lastInsertRowid)) as ChatMessageRow;
    advanceReadCursor(db, s.id, m.id); // 复活首条消息即已读（T-115）
    return { session: s, message: m };
  })();
  const prompt = buildChatTurnPrompt(db, sessionRow, content, project, refs.attachments);
  return {
    ok: true,
    session: sessionRow,
    message: messageRow,
    dispatch: {
      agentId,
      frame: buildAssignFrame(
        sessionRow,
        messageRow,
        prompt,
        project,
        getAgentById(db, agentId),
        sessionRow.session_id ?? undefined,
        refs.attachments,
      ),
    },
  };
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

/** 列表行形状（会话列 + 相关子查询聚合的 preview / message_count / 绑定任务引用 / topic / 未读数） */
interface SessionListRow {
  id: number;
  project_id: number;
  status: string;
  summary_json: string | null;
  preview: string | null;
  message_count: number;
  first_user_message: string | null;
  unread_count: number;
  bound_public_id: string | null;
  bound_status: string | null;
  /** 绑定派发 Agent（T-135；存量/未绑定 NULL） */
  agent_id: number | null;
  /** 绑定 Agent 名称（T-135 卡片次行展示；NULL = 未绑定/Agent 已删） */
  agent_name: string | null;
  created_at: string;
  updated_at: string;
}

/** Markdown 符号净化（T-135 卡片预览纯文本化）：剥离加粗/斜体/行内代码/链接/图片/标题/引用/
 *  无序列表项等行内语法标记只留可见文本——卡片预览不再露出 `**任务:` 一类星号；
 *  preview/topic/搜索片段单行化前统一经本函数 */
function stripMarkdownSyntax(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // 图片 → alt 文本
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接 → 链接文本
    .replace(/`([^`\n]*)`/g, '$1') // 行内代码 → 内容
    .replace(/^[ \t]*#{1,6}[ \t]*/gm, '') // 标题标记
    .replace(/^[ \t]*>[ \t]*/gm, '') // 引用标记
    .replace(/^[ \t]*[-*+][ \t]+/gm, '') // 无序列表项符
    .replace(/\*\*|__|\*|~~/g, ''); // 加粗/斜体/删除线标记
}

/** preview 单行化 + 截断（多行消息压成一行，超 CHAT_SESSION_PREVIEW_MAX 省略号收尾；
 *  先经 markdown 净化再单行化——T-135 预览纯文本） */
function previewOf(content: string | null): string | null {
  if (content === null) return null;
  const oneLine = stripMarkdownSyntax(content).replace(/\s+/g, ' ').trim();
  if (oneLine.length <= CHAT_SESSION_PREVIEW_MAX) return oneLine || null;
  return `${oneLine.slice(0, CHAT_SESSION_PREVIEW_MAX - 1)}…`;
}

/** 会话主题（T-115 列表卡片首行）：summary.title 优先（单行化防御 Agent 生成带换行），
 *  缺省回退首条用户消息单行截断；两者皆无 → null（web 显示「（暂无消息）」占位） */
function topicOf(summaryJson: string | null, firstUserMessage: string | null): string | null {
  if (summaryJson !== null) {
    const title = parseSummaryJson(summaryJson)?.title ?? null;
    const oneLine = previewOf(title);
    if (oneLine !== null) return oneLine;
  }
  return previewOf(firstUserMessage);
}

/** LIKE 通配符转义（\ % _）：配对 SQL 端 `ESCAPE '\'`——用户关键字按字面匹配，不吞通配符 */
function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 内容命中片段（T-81）：单行化后取命中处窗口（关键词前 ~16 字起、总长 SNIPPET_MAX 截断），
 *  截去部分省略号收尾；意外不命中（理论不可达，防御）回落 preview 单行化 */
function matchSnippet(content: string, qLower: string): string {
  // 命中窗口自净化后文本取（T-135 片段同预览纯文本化；检索匹配仍在原始正文 LIKE）
  const oneLine = stripMarkdownSyntax(content).replace(/\s+/g, ' ').trim();
  const idx = oneLine.toLowerCase().indexOf(qLower);
  if (idx < 0) {
    const fallback = previewOf(oneLine);
    return fallback ?? oneLine.slice(0, CHAT_SEARCH_SNIPPET_MAX);
  }
  const start = Math.max(0, idx - 16);
  const end = Math.min(oneLine.length, start + CHAT_SEARCH_SNIPPET_MAX);
  const body = oneLine.slice(start, end);
  return `${start > 0 ? '…' : ''}${body}${end < oneLine.length ? '…' : ''}`;
}

/** 单行会话的搜索命中信息（T-81）：主题（summary title）命中 → topic（片段 null，主题已在
 *  行内展示）；内容命中（最新一条匹配消息）→ content（片段截取）；两者同时命中 → content
 *  优先（更具体）；都不命中 → null。LIKE（SQL，NOCASE）与 JS indexOf（toLowerCase）对
 *  ASCII 大小写不敏感语义一致，中文逐字符相等，两端判定不会漂移 */
function matchOf(db: Database.Database, sessionId: number, summaryJson: string | null, q: string): ChatSessionListItemDTO['match'] {
  const qLower = q.toLowerCase();
  const pattern = `%${likeEscape(q)}%`;
  const hit = db
    .prepare(
      `SELECT content FROM chat_messages
       WHERE chat_session_id = ? AND kind = 'message' AND content LIKE ? ESCAPE '\\' COLLATE NOCASE
       ORDER BY id DESC LIMIT 1`,
    )
    .get(sessionId, pattern) as { content: string } | undefined;
  if (hit) return { kind: 'content', snippet: matchSnippet(hit.content, qLower) };
  let title: string | null = null;
  if (summaryJson !== null) {
    const summary = parseSummaryJson(summaryJson);
    title = summary?.title ?? null;
  }
  if (title !== null && title.toLowerCase().includes(qLower)) return { kind: 'topic', snippet: null };
  return null;
}

/**
 * 会话列表（属主全部会话；可选按项目/状态过滤/关键字检索）：active 优先 + updated_at 倒序，
 * 上限 CHAT_SESSION_LIST_LIMIT。preview = 最近一条对话消息（kind=message）单行截断；
 * topic = 会话主题（T-115 首行：summary.title 优先，回退首条用户消息单行截断）；
 * unread_count = 未读 Agent 回复数（T-115：last_read_message_id 之后 role=agent kind=message
 * 行数——chat_fail 只置用户行 failed 不落 agent 行，失败不计未读，打开会话后可见 failed 行）；
 * message_count = 对话消息条数（元回合不计）；task = 绑定任务引用（T-β 互链：converted
 * 徽章/接续入口 + active 伴随标识）。
 * q（T-81 关键字检索）：主题（summary_json $.title）LIKE ∪ 消息正文 EXISTS 子查询，
 * 限本人会话（user_id 条件在外层 AND，子查询经 chat_session_id 天然限定），量级小无需 FTS；
 * 命中行携 match（内容片段/主题命中标识），未检索 match 恒 null。
 * （T-α 起 24h 懒回收已移除：空会话不再产生，其防孤儿使命消失；CHAT_SESSION_CAP 兜底）
 */
export function listChatSessionsForUser(
  db: Database.Database,
  userId: number,
  opts: { projectId?: number; status?: ChatSessionStatus; q?: string } = {},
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
  if (opts.q !== undefined && opts.q !== '') {
    const pattern = `%${likeEscape(opts.q)}%`;
    conds.push(
      `(json_extract(s.summary_json, '$.title') LIKE ? ESCAPE '\\' COLLATE NOCASE
        OR EXISTS (SELECT 1 FROM chat_messages m
          WHERE m.chat_session_id = s.id AND m.kind = 'message' AND m.content LIKE ? ESCAPE '\\' COLLATE NOCASE))`,
    );
    params.push(pattern, pattern);
  }
  const rows = db
    .prepare(
      `SELECT s.id, s.project_id, s.status, s.summary_json, s.created_at, s.updated_at,
        (SELECT m.content FROM chat_messages m WHERE m.chat_session_id = s.id AND m.kind = 'message' ORDER BY m.id DESC LIMIT 1) AS preview,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_session_id = s.id AND m.kind = 'message') AS message_count,
        (SELECT m2.content FROM chat_messages m2 WHERE m2.chat_session_id = s.id AND m2.role = 'user' AND m2.kind = 'message' ORDER BY m2.id ASC LIMIT 1) AS first_user_message,
        (SELECT COUNT(*) FROM chat_messages m3 WHERE m3.chat_session_id = s.id AND m3.kind = 'message' AND m3.role = 'agent' AND m3.id > COALESCE(s.last_read_message_id, 0)) AS unread_count,
        (SELECT t.public_id FROM tasks t WHERE t.chat_session_id = s.id ORDER BY t.id DESC LIMIT 1) AS bound_public_id,
        (SELECT t2.status FROM tasks t2 WHERE t2.chat_session_id = s.id ORDER BY t2.id DESC LIMIT 1) AS bound_status,
        s.agent_id,
        a.name AS agent_name
       FROM chat_sessions s
       LEFT JOIN agents a ON a.id = s.agent_id
       WHERE ${conds.join(' AND ')}
       ORDER BY CASE s.status WHEN 'active' THEN 0 ELSE 1 END, s.updated_at DESC, s.id DESC
       LIMIT ${CHAT_SESSION_LIST_LIMIT}`,
    )
    .all(...params) as SessionListRow[];
  const q = opts.q !== undefined && opts.q !== '' ? opts.q : null;
  return rows.map((r) => ({
    id: r.id,
    project_id: r.project_id,
    status: r.status as ChatSessionListItemDTO['status'],
    summary: r.summary_json ? parseSummaryJson(r.summary_json) : null,
    task: r.bound_public_id !== null && r.bound_status !== null
      ? { public_id: r.bound_public_id, status: r.bound_status as ChatSessionTaskRef['status'] }
      : null,
    topic: topicOf(r.summary_json, r.first_user_message),
    preview: previewOf(r.preview),
    message_count: r.message_count,
    unread_count: r.unread_count,
    agent_id: r.agent_id ?? null,
    agent_name: r.agent_name ?? null,
    match: q !== null ? matchOf(db, r.id, r.summary_json, q) : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

/** 已读游标推进（只前进不后退）：last_read_message_id = max(现值, messageId)。
 *  打开会话上报（ messageId=当前 MAX(id)）与用户发消息（messageId=新落行 id）共用 */
function advanceReadCursor(db: Database.Database, sessionId: number, messageId: number): void {
  db.prepare(
    'UPDATE chat_sessions SET last_read_message_id = MAX(COALESCE(last_read_message_id, 0), ?) WHERE id = ?',
  ).run(messageId, sessionId);
}

/** 打开会话上报已读（T-115）：游标推进到会话当前最大消息 id（任意 kind——task_progress 等
 *  下行行一并视为已读），返回是否命中属主会话（路由层据 false 404）。
 *  读侧操作：不 bump updated_at（不影响列表排序） */
export function markChatSessionRead(db: Database.Database, userId: number, sessionId: number): boolean {
  const session = getChatSessionRow(db, sessionId, userId);
  if (!session) return false;
  const maxId = (db
    .prepare('SELECT COALESCE(MAX(id), 0) AS n FROM chat_messages WHERE chat_session_id = ?')
    .get(session.id) as { n: number }).n;
  advanceReadCursor(db, session.id, maxId);
  return true;
}

/** 已读游标推进合成行（T-126）：已读上报成功后路由层经 pushUser 推**账号所有者全部连接**
 *  （天然覆盖多端）——不落库（REST 响应不含该 kind）：id=-(会话 id) 合成负数 id（沿用
 *  tool_activity 负数 id 先例；前端按 kind 判别，两类合成行命名空间互不冲突）、role=system、
 *  content 单行说明。前端收到即实时清零该会话未读徽标（跨端无滞后，无需重连/等下条消息）。 */
export function buildSessionReadMessage(sessionId: number): ChatMessageDTO {
  return {
    id: -sessionId,
    role: 'system',
    kind: 'session_read',
    content: '已读上报：未读已清零',
    status: 'replied',
    error: null,
    attachments: [],
    milestone: null,
    task_public_id: null,
    inject_state: null,
    verdict: null,
    tool: null,
    options_json: null,
    edited_at: null, // 合成行恒 null（edited_at 仅持久化用户行携带，T-137）
    created_at: new Date().toISOString(),
  };
}

/** 项目内在线 Agent（聊天派发目标；连接存活由路由层经 wsHub.agentConnected 复核） */
export function findOnlineChatAgent(db: Database.Database, projectId: number, userId: number): number | null {
  const row = db
    .prepare("SELECT id FROM agents WHERE project_id = ? AND user_id = ? AND status = 'online' ORDER BY id LIMIT 1")
    .get(projectId, userId) as { id: number } | undefined;
  return row?.id ?? null;
}

/** 项目内在线 Agent id 列表（T-135 回退派发候选序，id 升序）：绑定/指定 Agent 离线时按序取
 *  首个连接存活者；连接存活由路由层经 wsHub.agentConnected 逐个复核 */
export function listOnlineChatAgentIds(db: Database.Database, projectId: number, userId: number): number[] {
  const rows = db
    .prepare("SELECT id FROM agents WHERE project_id = ? AND user_id = ? AND status = 'online' ORDER BY id")
    .all(projectId, userId) as Array<{ id: number }>;
  return rows.map((r) => r.id);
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
  agent: AgentRow | null,
  resume: string | undefined,
  images?: readonly ChatImageAttachment[],
): ChatDispatch['frame'] {
  return {
    type: 'chat_assign',
    chat_id: session.id,
    message_id: messageRow.id,
    prompt,
    // T-131 聊天线程 workdir 同派发三级链（agent 本地路径 ?? project.repo_path；皆缺 '' 由
    // agent 侧 ChatAssignSchema min(1) 拒收浮出——聊天侧无派发报错通道）
    workdir: chatAssignWorkdir(agent, project),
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

/** 会话当前活跃绑定任务（T-δ 注入路由/确认寻址）：最新一条 chat_session_id 指向本会话且
 *  非终止态的任务行；无（未绑定/已终态）→ null。转化独占保证 ≤1 行 */
export function activeBoundTaskOf(db: Database.Database, sessionId: number): TaskRow | null {
  return (
    (db
      .prepare(
        "SELECT * FROM tasks WHERE chat_session_id = ? AND status NOT IN ('done','failed','cancelled') ORDER BY id DESC LIMIT 1",
      )
      .get(sessionId) as TaskRow | undefined) ?? null
  );
}

/** 用户消息：落 pending 行 → 组 prompt（首轮烘角色块；带图时烘【附带图片】说明）→ 返回派发意图。
 *  imageIds 可选（≤3，POST /api/uploads 预上传 id）：归属/大小校验见 resolveChatImageRefs。
 *  T-δ 注入路由：会话有活跃绑定任务（非终态）→ 消息改走判定回合（inject_state=judging）——
 *  只读 chat-runner 输出意图分类判定，人工确认注入/忽略（不做自动意图分流）；判定 prompt
 *  用独立新会话执行（不 resume 会话、判定成功也不回写 session_id——保会话对话上下文纯净） */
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
  // T-δ：执行期（活跃绑定任务在）→ 判定回合（inject_state=judging；独立会话无 resume）
  const boundTask = activeBoundTaskOf(db, session.id);
  const injectFlow = boundTask !== null;
  const info = db
    .prepare(
      "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, attachments_json, inject_state) VALUES (?, 'user', 'message', ?, 'pending', ?, ?)",
    )
    .run(session.id, content, attachmentsJson, injectFlow ? 'judging' : null);
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatMessageRow;
  // 用户发消息即视为已读此前全部消息（T-115：回复前必已见上下文，游标只前进不后退）
  advanceReadCursor(db, session.id, row.id);
  // 绑定随派发更新（T-135）：本回合派发 Agent 即新绑定（指定/绑定 Agent 离线回退后绑定同步落库）
  db.prepare('UPDATE chat_sessions SET agent_id = ? WHERE id = ?').run(agentId, session.id);
  return { ok: true, message: row, dispatch: buildTurnDispatch(db, session, row, content, project, agentId, boundTask, refs.attachments) };
}

/** 回合派发组装（T-137 抽取自 postChatMessageForUser，编辑重发复用）：T-δ 路由——会话有活跃
 *  绑定任务 → 判定回合 prompt（独立会话无 resume）；否则常规转写 prompt + 会话 resume 接续。
 *  返回派发意图（agentId + chat_assign 帧），由调用方落库后 agentSend */
function buildTurnDispatch(
  db: Database.Database,
  session: ChatSessionRow,
  row: ChatMessageRow,
  content: string,
  project: ProjectRow | null,
  agentId: number,
  boundTask: TaskRow | null,
  attachments: readonly ChatImageAttachment[],
): ChatDispatch {
  if (boundTask !== null) {
    const prompt = buildInjectVerdictPrompt(boundTask, content, attachments);
    return { agentId, frame: buildAssignFrame(session, row, prompt, project, getAgentById(db, agentId), undefined, attachments) };
  }
  const prompt = buildChatTurnPrompt(db, session, content, project, attachments);
  return {
    agentId,
    frame: buildAssignFrame(session, row, prompt, project, getAgentById(db, agentId), session.session_id ?? undefined, attachments),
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
  // 绑定随派发更新（T-135）：总结元回合同样派发——派发 Agent 即新绑定（回退场景同步落库）
  db.prepare('UPDATE chat_sessions SET agent_id = ? WHERE id = ?').run(agentId, session.id);
  // 总结为独立新会话执行（不 resume 聊天会话）：转写块自带全部上下文，CLI 会话丢失不失真
  return {
    ok: true,
    message: row,
    dispatch: { agentId, frame: buildAssignFrame(session, row, buildSummarizePrompt(db, session), project, getAgentById(db, agentId), undefined) },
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

/** 续轮轻量语言提醒（T-97）：首轮「用简体中文」约束烘在角色块里，resume 长会话易淡忘——
 *  续轮（resume 路径）每轮 prepend 一行提醒，不再依赖首轮记忆延续 */
export const CHAT_LANGUAGE_REMINDER =
  '【语言提醒 · 平台自动追加】请用简体中文回复；代码、标识符、文件路径、命令、错误信息原文保留英文，技术名词中英混排可接受。';

/** 注入帧语言提醒尾行（T-97）：task_inject 帧 content 尾部附加一行——Agent 侧 wrapInjectContent
 *  只加来源头，语言漂移在长任务后半程同样发生；确认注入与断线对账重发两处共用同一 helper 保证同形。
 *  任务线程留痕行（comment 审计记录）不附加，保持留痕=用户原文。 */
export const TASK_INJECT_LANG_REMINDER = '（另：请继续用简体中文叙述任务线程回复；代码、标识符、文件路径、命令、错误信息原文保留英文。）';

/** task_inject 帧下行内容：用户原文 + 语言提醒尾行 */
export function buildTaskInjectFrameContent(content: string): string {
  return `${content}\n${TASK_INJECT_LANG_REMINDER}`;
}

/** 首轮烘角色块（需求沟通助手职责与约束）；后续轮次直发用户消息（resume 会话已含上下文；
 *  带图轮次仍 prepend【附带图片】说明——resume 会话不含本轮新图信息）+ 轻量语言提醒（T-97）。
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
  if (session.session_id) {
    const body = imageNote ? `${imageNote}\n\n${content}` : content;
    return `${CHAT_LANGUAGE_REMINDER}\n\n${body}`;
  }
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
    '3. 不要输出 TASK_RELAY_FILE / TASK_RELAY_SPLIT 等平台标记行（本通道为纯对话）；但需要向用户提出待确认问题时，可在回合末用 TASK_RELAY_ASK 标记行提问：`TASK_RELAY_ASK: <问题>` 独立成行（置于代码围栏之外），并可附 2-8 行 `TASK_RELAY_OPTION: <选项>` 给出候选项（前端渲染为选项按钮，用户可点选也可自由输入答复，收到答复后你在同一会话继续后续回合）；普通叙述性提问不要使用该标记；',
    '4. 当需求足够明确时，主动给出方案要点总结（目标/范围/验收标准），供用户确认后创建任务。',
    '5. 需要对比多个方案或说明布局/结构时，可用 ```svg 围栏代码块输出简单线框示意图（前端会将其渲染为图片；线框级即可，注明方案名与关键区块，不必追求视觉精细）；探索/对比稿保持普通 ```svg 围栏，草稿不进执行上下文。',
    '6. 定稿判定权在用户：不要自行认定定稿——某张线框用户认可为最终方案时，先询问用户确认「是否定稿？属于哪个方面（如布局/配色/整体，可由你总结拟定、用户确认或修改）」，确认后才用 ```svg final <方面词> 围栏重新输出该定稿（方面词未带归默认方面）；前端对定稿显示「定稿」徽章。',
    '7. 单一方面只保留最新定稿作为验收基线：重新定稿时对同方面输出新的 ```svg final <同方面词>，旧定稿自动降级（去徽章、不再烘入验收标准）；不同方面的定稿可共存。建任务时仅每个方面最新定稿转存为验收样例并烘入执行上下文，草稿与被降级旧定稿不进执行上下文（侧边栏附件区仍全量保留供回溯）。',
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
    '1. 只输出一个 JSON 对象（不要代码围栏、不要任何多余文字）：{"title": "<标题>", "description": "<描述>"}',
    '2. 用简体中文；title 为 ≤40 字名词短语，准确概括「做了什么改动」（不写整句、不写过程叙事）；',
    '3. description 用 Markdown 分节组织（### 小标题），按顺序：### 背景/问题（为何要做）→ ### 目标（完成时达到什么）→ ### 解决方式（怎么改）→ ### 范围（涉及哪些模块/文件）→ ### 验收标准（逐条列表，如何判定完成）；≤2000 字；',
    '4. 不要输出 TASK_RELAY_FILE / TASK_RELAY_ASK 等平台标记行。',
    '',
    '【对话记录】',
    transcript,
  ].join('\n');
}

/* ---------- 总结产物解析（T-104 迁 shared 共用；此处再导出保持 hub 既有引用面不变） ---------- */

export { parseSummaryJson };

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

/** T-125 对话 token 上报：frame.model_usage → 落库 JSON（与任务侧 handleComplete 同形防御——
 *  非对象/数组 → null 留空不造数；stats-service 按项目聚合对话侧 token 的数据源） */
function usageJsonOf(usage: unknown): string | null {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  return JSON.stringify(usage);
}

/** chat_reply：常规回合 → 落 agent 消息 + 会话 session_id 接续；总结回合 → 解析产物落 summary_json（解析失败置 failed）。
 *  T-δ 判定回合（turn.inject_state=judging）→ 解析意图判定：status=replied + inject_state=confirm
 *  + verdict_json（解析失败兜底 unclear——仍交人工确认）；不落 agent 行、不回写 session.session_id
 *  （判定在独立会话执行）。返回落库消息行（gateway 据此推 chat.event）：成功=summary/agent 新行
 *  /判定更新的用户行；解析失败=failed 请求行。
 *  T-116 待确认提问：frame.question 非空（常规 message 回合）→ 叙述行（result 经
 *  stripAskMarkerLines 清洁标记行后非空才落）+ question 行（options_json 携选项）双落库，
 *  message=question 行、extra=[叙述行]（gateway 先推 extra 再推 message，时间线自然序）。
 *  T-125 对话 token 上报：frame.model_usage 随各路径**主载荷行**落库（常规=agent 行、
 *  提问=question 行、总结=summary 行/failed 请求行、判定=更新的用户行）——一回合一次执行
 *  只记一行防双计；未携/非法 → NULL（旧 Agent 兼容，历史回合留空不造数） */
export function handleChatReply(
  db: Database.Database,
  frame: { chat_id: number; message_id: number; session_id: string; result: string; question?: string; options?: string[]; model_usage?: Record<string, unknown> },
  agentUserId: number,
  agentProjectId: number,
): ChatServiceResult<{ message: ChatMessageRow; extra?: ChatMessageRow[] }> {
  const owned = ownedPendingTurn(db, frame.chat_id, frame.message_id, agentUserId, agentProjectId);
  if (!owned.ok) return { ok: false, code: owned.code };
  const { session, turn } = owned;
  // T-125：回合 token usage JSON（各路径主载荷行落库；未携/非法 → null）
  const usageJson = usageJsonOf(frame.model_usage);
  if (turn.inject_state === 'judging') {
    const verdict = parseInjectVerdict(frame.result);
    db.prepare(
      "UPDATE chat_messages SET status = 'replied', inject_state = 'confirm', verdict_json = ?, model_usage_json = ? WHERE id = ?",
    ).run(JSON.stringify(verdict), usageJson, turn.id);
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?").run(session.id);
    const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(turn.id) as ChatMessageRow;
    return { ok: true, message };
  }
  if (turn.kind === 'summarize_request') {
    const summary = parseSummaryJson(frame.result);
    let settledId = 0;
    db.transaction(() => {
      if (summary) {
        const info = db
          .prepare(
            "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, model_usage_json) VALUES (?, 'system', 'summary', ?, 'replied', ?)",
          )
          .run(session.id, frame.result, usageJson);
        settledId = Number(info.lastInsertRowid);
        db.prepare("UPDATE chat_messages SET status = 'replied' WHERE id = ?").run(turn.id);
        // updated_at 统一 SQL datetime('now')（与表默认格式一致，避免 ISO/空格两种格式混存）
        db.prepare("UPDATE chat_sessions SET summary_json = ?, updated_at = datetime('now') WHERE id = ?").run(
          JSON.stringify(summary),
          session.id,
        );
      } else {
        // 解析失败：请求行置 failed（UI 显示错误可重试）；不写 summary_json（保留上次成功产物）
        // T-125：失败回合同样消耗 token——usage 随请求行落库（统计不丢账）
        db.prepare("UPDATE chat_messages SET status = 'failed', error = 'parse_failed', model_usage_json = ? WHERE id = ?").run(
          usageJson,
          turn.id,
        );
        settledId = turn.id;
      }
    })();
    // settledId 两分支均已指向载荷行：成功=新 summary 行；解析失败=failed 请求行
    const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(settledId) as ChatMessageRow;
    return { ok: true, message };
  }
  /* ---------- T-116 待确认提问回合：frame.question 非空 → 叙述行 + question 行双落库 ----------
   * 叙述清洁：result 剥离围栏外 TASK_RELAY_ASK/OPTION 标记行（标记已由协议字段消费，不入气泡正文）；
   * 清洁后为空（agent 只输出标记行）→ 不落叙述行，仅 question 行。选项防御性过滤（非字符串/空串剔除）；
   * question 仅在常规 message 回合生效（judging/summarize_request 分支在前已返回，不受染） */
  const askText = typeof frame.question === 'string' ? frame.question.trim() : '';
  if (askText !== '' && turn.kind === 'message') {
    const narrative = stripAskMarkerLines(frame.result).trim();
    const options = Array.isArray(frame.options)
      ? frame.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).slice(0, 8)
      : [];
    let narrativeRowId = 0;
    let questionRowId = 0;
    db.transaction(() => {
      if (narrative !== '') {
        const info = db
          .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'agent', 'message', ?, 'replied')")
          .run(session.id, narrative);
        narrativeRowId = Number(info.lastInsertRowid);
      }
      // T-125：提问回合同为一次执行——usage 记 question 主载荷行（叙述行不双计）
      const qInfo = db
        .prepare(
          "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, options_json, model_usage_json) VALUES (?, 'agent', 'question', ?, 'replied', ?, ?)",
        )
        .run(session.id, askText, options.length > 0 ? JSON.stringify(options) : null, usageJson);
      questionRowId = Number(qInfo.lastInsertRowid);
      db.prepare("UPDATE chat_messages SET status = 'replied' WHERE id = ?").run(turn.id);
      // session_id 接续：用户答复后下一轮 chat_assign 携 resume → Agent 接续提问上下文
      db.prepare("UPDATE chat_sessions SET session_id = ?, updated_at = datetime('now') WHERE id = ?").run(frame.session_id, session.id);
    })();
    const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(questionRowId) as ChatMessageRow;
    const extra =
      narrativeRowId > 0 ? [db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(narrativeRowId) as ChatMessageRow] : undefined;
    return { ok: true, message, ...(extra ? { extra } : {}) };
  }
  let agentRowId = 0;
  db.transaction(() => {
    const info = db
      .prepare(
        "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, model_usage_json) VALUES (?, 'agent', 'message', ?, 'replied', ?)",
      )
      .run(session.id, frame.result, usageJson);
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
 *  T-δ 判定回合（inject_state=judging）失败 → 注入流程随回合终止（dropped；重发消息重启判定）。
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
    if (turn.inject_state === 'judging') {
      db.prepare("UPDATE chat_messages SET inject_state = 'dropped' WHERE id = ?").run(turn.id);
    }
    if (frame.reason === 'executor_error' && turn.kind === 'message' && turn.inject_state !== 'judging') {
      db.prepare('UPDATE chat_sessions SET session_id = NULL, updated_at = datetime(\'now\') WHERE id = ?').run(session.id);
    }
  })();
  const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(turn.id) as ChatMessageRow;
  return { ok: true, message };
}

/* ---------- 回合中断与编辑重发（T-137） ---------- */

/** 中断当前回合（web 中断按钮 → routes 校验归属+caps 后调用）：最新 pending 行置 cancelled
 *  （T-δ 判定回合随中断终止：inject_state judging → dropped）；调用方随后下发 chat_cancel 帧
 *  （agent 终止 CLI 子进程后回 chat_cancelled 补不完整回复原文与 session_id）。
 *  无 pending 行 → no_pending_turn（409：重复中断/回合已结束，幂等无副作用） */
export function cancelChatTurnForUser(
  db: Database.Database,
  userId: number,
  sessionId: number,
): ChatServiceResult<{ message: ChatMessageRow }> {
  const session = getChatSessionRow(db, sessionId, userId);
  if (!session) return { ok: false, code: 'not_found' };
  expireStaleChatTurns(db, session.id);
  const turn = db
    .prepare("SELECT * FROM chat_messages WHERE chat_session_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1")
    .get(session.id) as ChatMessageRow | undefined;
  if (!turn) return { ok: false, code: 'no_pending_turn' };
  db.transaction(() => {
    db.prepare("UPDATE chat_messages SET status = 'cancelled' WHERE id = ?").run(turn.id);
    if (turn.inject_state === 'judging') {
      db.prepare("UPDATE chat_messages SET inject_state = 'dropped' WHERE id = ?").run(turn.id);
    }
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?").run(session.id);
  })();
  const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(turn.id) as ChatMessageRow;
  return { ok: true, message };
}

/** chat_cancelled 回执（agent 终止当前回合后上行）：用户行置 cancelled（routes 中断路径已置 →
 *  此处补 pending 边缘态）；partial_result 非空 → 落 agent 行 status=cancelled 保留原文标记
 *  （页面折叠展示；同回合已有 partial 行 → 幂等不重落）；session_id 回写保持 resume 接续性
 *  （中断回合内容已入 CLI 会话文件，下一轮 resume 不丢上下文）。返回待推行（partial 行优先，
 *  无 partial → 用户行）供 gateway 推 chat.event */
export function handleChatCancelled(
  db: Database.Database,
  frame: { chat_id: number; message_id: number; session_id?: string; partial_result?: string },
  agentUserId: number,
  agentProjectId: number,
): ChatServiceResult<{ message: ChatMessageRow }> {
  const session = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(frame.chat_id) as ChatSessionRow | undefined;
  if (!session || session.user_id !== agentUserId || session.project_id !== agentProjectId) return { ok: false, code: 'not_found' };
  const turn = db
    .prepare('SELECT * FROM chat_messages WHERE id = ? AND chat_session_id = ?')
    .get(frame.message_id, frame.chat_id) as ChatMessageRow | undefined;
  if (!turn) return { ok: false, code: 'stale' };
  // 幂等防御：同回合已落 partial 行（重复/迟到帧）→ 不重落（agent 每回合单点单发，风险极低）
  const existing = db
    .prepare("SELECT id FROM chat_messages WHERE chat_session_id = ? AND role = 'agent' AND kind = 'message' AND status = 'cancelled' AND id > ? LIMIT 1")
    .get(frame.chat_id, turn.id) as { id: number } | undefined;
  const partial = typeof frame.partial_result === 'string' ? frame.partial_result.trim() : '';
  let partialRowId = 0;
  db.transaction(() => {
    if (turn.status === 'pending') {
      db.prepare("UPDATE chat_messages SET status = 'cancelled' WHERE id = ?").run(turn.id);
      if (turn.inject_state === 'judging') {
        db.prepare("UPDATE chat_messages SET inject_state = 'dropped' WHERE id = ?").run(turn.id);
      }
    }
    if (partial !== '' && existing === undefined) {
      const info = db
        .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'agent', 'message', ?, 'cancelled')")
        .run(session.id, partial);
      partialRowId = Number(info.lastInsertRowid);
    }
    if (typeof frame.session_id === 'string' && frame.session_id !== '') {
      db.prepare("UPDATE chat_sessions SET session_id = ?, updated_at = datetime('now') WHERE id = ?").run(frame.session_id, session.id);
    }
  })();
  const message = db
    .prepare('SELECT * FROM chat_messages WHERE id = ?')
    .get(partialRowId > 0 ? partialRowId : turn.id) as ChatMessageRow;
  return { ok: true, message };
}

/** 编辑重发（T-137）：用户消息原址覆盖（content + edited_at 标记）并以新内容续起新回合——
 *  status 重置 pending、error 清空、inject_state 按 T-δ 路由重置（绑定任务在 → judging）；
 *  图片附件不变（仅改措辞）。守卫同发消息：active 会话 + 无在跑回合 + 消息上限；
 *  行守卫：role=user + kind=message + 非 pending（在跑回合不可编辑——先中断再编辑）。
 *  上下文语义：CLI 会话 resume 不丢——旧措辞与中断/旧回复留在会话与时间线，Agent 感知措辞变更 */
export function editChatMessageForUser(
  db: Database.Database,
  userId: number,
  sessionId: number,
  messageId: number,
  content: string,
  agentId: number,
): ChatServiceResult<{ message: ChatMessageRow; dispatch: ChatDispatch }> {
  const session = getChatSessionRow(db, sessionId, userId);
  if (!session) return { ok: false, code: 'not_found' };
  expireStaleChatTurns(db, session.id);
  const guard = chatTurnGuard(db, session);
  if (guard) return { ok: false, code: guard };
  const row = db
    .prepare('SELECT * FROM chat_messages WHERE id = ? AND chat_session_id = ?')
    .get(messageId, session.id) as ChatMessageRow | undefined;
  if (!row || row.role !== 'user' || row.kind !== 'message' || row.status === 'pending') {
    return { ok: false, code: 'not_editable' };
  }
  const project = getProject(db, session.project_id, userId);
  const boundTask = activeBoundTaskOf(db, session.id);
  db.transaction(() => {
    db.prepare(
      "UPDATE chat_messages SET content = ?, edited_at = datetime('now'), status = 'pending', error = NULL, inject_state = ? WHERE id = ?",
    ).run(content, boundTask !== null ? 'judging' : null, row.id);
    db.prepare('UPDATE chat_sessions SET agent_id = ? WHERE id = ?').run(agentId, session.id);
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?").run(session.id);
  })();
  const updated = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(row.id) as ChatMessageRow;
  return {
    ok: true,
    message: updated,
    dispatch: buildTurnDispatch(db, session, updated, content, project, agentId, boundTask, parseChatAttachments(row.attachments_json)),
  };
}

/* ---------- 任务进度进伴随会话（T-γ：chat_progress 帧 → task_progress 消息） ---------- */

/**
 * 落一条任务进度消息（hub 固定事件用：started/complete/failed/cancelled 终态收尾模板；
 * milestone=null = 无固定里程碑的系统下行行，T-102 等待确认提醒等 Hub 自发进度用）。
 * 纯下行：kind=task_progress + role=system + status=replied（不占回合、不入 hasActivePendingTurn /
 * chatTurnGuard 的 pending 判定）；配额不在此检查（hub 固定事件为状态机驱动，无滥用向量；
 * agent 上报配额在 handleChatProgress）。会话非 active（已归档/弃置）→ 跳过返回 null。
 * 返回落库行（gateway/routes 据此推 chat.event），未绑定会话 → null。
 */
export function recordTaskProgress(
  db: Database.Database,
  task: { public_id: string; user_id: number; chat_session_id: number | null },
  milestone: ChatMilestone | null,
  content: string,
): ChatMessageRow | null {
  if (task.chat_session_id === null) return null;
  const session = db
    .prepare('SELECT id, user_id, status FROM chat_sessions WHERE id = ?')
    .get(task.chat_session_id) as { id: number; user_id: number; status: string } | undefined;
  if (!session || session.user_id !== task.user_id || session.status !== 'active') return null;
  const info = db
    .prepare(
      "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, milestone, task_public_id) VALUES (?, 'system', 'task_progress', ?, 'replied', ?, ?)",
    )
    .run(session.id, content, milestone, task.public_id);
  db.prepare("UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?").run(session.id);
  return db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatMessageRow;
}

/* ---------- 对话线程工具活动转发 + waiting_confirm 等待提醒（T-102 超时双轨 · Hub 侧） ---------- */

/**
 * chat_tool_activity 帧（Agent→Hub，对话线程回合内工具活动快照）校验与合成转发载荷：
 * 校验链——会话归属本 agent 且 active（not_found）→ 回合行存在且仍 pending（stale：
 * 已回复/失败/迟到的活动帧不转发，防回合结束后前端已被清除的状态被重新拉起）。
 * **不落库**（REST 响应不含 kind=tool_activity）：返回 chat.event 合成行——id=-(回合
 * message_id) 负数合成 id（与真实行 id≥1 永不冲突，前端据此反解回合）、tool 携工具名、
 * content 携单行摘要；gateway 据此推 chat.event 给会话属主。
 */
export function handleChatToolActivity(
  db: Database.Database,
  frame: { chat_id: number; message_id: number; tool: string; summary: string },
  agentUserId: number,
  agentProjectId: number,
): { ok: true; sessionId: number; message: ChatMessageDTO } | { ok: false; code: string } {
  const session = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(frame.chat_id) as ChatSessionRow | undefined;
  if (!session || session.user_id !== agentUserId || session.project_id !== agentProjectId || session.status !== 'active') {
    return { ok: false, code: 'not_found' };
  }
  const turn = db
    .prepare('SELECT id, status FROM chat_messages WHERE id = ? AND chat_session_id = ?')
    .get(frame.message_id, session.id) as { id: number; status: string } | undefined;
  if (!turn || turn.status !== 'pending') return { ok: false, code: 'stale' };
  const message: ChatMessageDTO = {
    id: -frame.message_id,
    role: 'system',
    kind: 'tool_activity',
    content: frame.summary,
    status: 'replied',
    error: null,
    attachments: [],
    milestone: null,
    inject_state: null,
    verdict: null,
    tool: frame.tool,
    options_json: null, // 合成行恒 null（options_json 仅持久化 question 行携带，T-116）
    task_public_id: null, // 合成行恒 null（task_public_id 仅持久化 task_progress 行携带，T-127）
    edited_at: null, // 合成行恒 null（edited_at 仅持久化用户行携带，T-137）
    created_at: new Date().toISOString(),
  };
  return { ok: true, sessionId: session.id, message };
}

/** 等待提醒扫描行形状（tasks + 本轮 question 时刻） */
interface WaitingScanRow {
  id: number;
  user_id: number;
  public_id: string;
  title: string;
  chat_session_id: number;
}

export interface WaitingReminderHit {
  userId: number;
  taskPublicId: string;
  chatSessionId: number;
  row: ChatMessageRow;
}

/** SQLite datetime('now') 为 UTC 空格式时间戳（YYYY-MM-DD HH:MM:SS）；Date.parse 无 TZ 视作
 *  本地时区 → 差出 TZ 偏移（实测 CST +8h：3h 前的 question 被算成 11h）。空格式显式按 UTC
 *  解析；ISO（T 分隔/带 Z）直通 Date.parse。 */
function sqlUtcMs(s: string): number {
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
}

/**
 * waiting_confirm 等待提醒扫描（T-102，搭载 gateway 看门狗 tick 周期调用）：
 * 对每个「绑定 active 会话且停留 waiting_confirm」的任务取**本轮**（最近一条）question 消息，
 * 停留超 thresholdMs 且本轮尚未提醒过（本轮 question 之后无 WAITING_REMIND_MARKER 前缀的
 * task_progress 行）→ 经 recordTaskProgress 落一条系统提醒并返回命中（gateway 推 chat.event）。
 * 只提醒不熔断：任务状态不变、无自动取消；每轮 waiting 恰好一条（回答后 status 离开
 * waiting_confirm 不再扫到；再次 question 进入新一轮 → 时间戳晚于旧提醒 → 再提醒一次）。
 * 未绑定会话/会话已归档（converted/closed）的任务自然跳过（recordTaskProgress 返回 null 不入命中）。
 */
export function sweepWaitingConfirmReminders(db: Database.Database, opts: { thresholdMs: number; now: number }): WaitingReminderHit[] {
  const tasks = db
    .prepare("SELECT id, user_id, public_id, title, chat_session_id FROM tasks WHERE status = 'waiting_confirm' AND chat_session_id IS NOT NULL")
    .all() as WaitingScanRow[];
  const hits: WaitingReminderHit[] = [];
  for (const task of tasks) {
    const question = db
      .prepare("SELECT created_at FROM messages WHERE task_id = ? AND kind = 'question' ORDER BY id DESC LIMIT 1")
      .get(task.id) as { created_at: string } | undefined;
    if (!question) continue; // 无 question 的 waiting_confirm（理论不可达，防御跳过）
    const askedMs = sqlUtcMs(question.created_at);
    if (!Number.isFinite(askedMs) || opts.now - askedMs < opts.thresholdMs) continue;
    const lastRemind = db
      .prepare(
        "SELECT created_at FROM chat_messages WHERE chat_session_id = ? AND kind = 'task_progress' AND content LIKE ? || '%' ORDER BY id DESC LIMIT 1",
      )
      .get(task.chat_session_id, WAITING_REMIND_MARKER) as { created_at: string } | undefined;
    if (lastRemind) {
      const remindedMs = sqlUtcMs(lastRemind.created_at);
      if (Number.isFinite(remindedMs) && remindedMs >= askedMs) continue; // 本轮已提醒过
    }
    const waitedHours = Math.max(1, Math.round((opts.now - askedMs) / 3600_000));
    const title = task.title.length > 60 ? `${task.title.slice(0, 59)}…` : task.title;
    const row = recordTaskProgress(
      db,
      { public_id: task.public_id, user_id: task.user_id, chat_session_id: task.chat_session_id },
      null,
      `${WAITING_REMIND_MARKER}任务 ${task.public_id}「${title}」已等待你的确认 ${waitedHours} 小时——到任务详情页选择选项或答复即可继续执行；任务会一直等待，不会自动取消。`,
    );
    if (row) hits.push({ userId: task.user_id, taskPublicId: task.public_id, chatSessionId: task.chat_session_id, row });
  }
  return hits;
}

/**
 * chat_progress 帧（Agent→Hub 里程碑回传；gateway 调用后据返回消息推 chat.event）：
 * 校验链——任务归属本 agent（not_found=404 语义）→ 任务↔会话绑定一致（binding_mismatch：
 * 未绑定该会话/会话非 active/会话属主不符——绑定期任务进度只进伴随频道）→ 任务非终态
 * （terminal_state：终态收尾消息由 hub 生命周期写入，agent 帧迟到即弃）→ 配额
 * （progress_cap：agent 上报兜底上限，超出丢弃）。通过 → 落 kind=task_progress 行并返回。
 */
export function handleChatProgress(
  db: Database.Database,
  frame: { chat_id: number; task_id: string; content: string; milestone?: string },
  agentUserId: number,
  agentProjectId: number,
  agentId: number,
): ChatServiceResult<{ message: ChatMessageRow }> {
  const task = getTaskByPublicId(db, frame.task_id);
  if (!task || task.user_id !== agentUserId || task.project_id !== agentProjectId || task.agent_id !== agentId) {
    return { ok: false, code: 'not_found' };
  }
  if (isTerminal(task.status as TaskStatus)) return { ok: false, code: 'terminal_state' };
  if (task.chat_session_id === null || task.chat_session_id !== frame.chat_id) return { ok: false, code: 'binding_mismatch' };
  const session = db
    .prepare('SELECT id, user_id, status FROM chat_sessions WHERE id = ?')
    .get(frame.chat_id) as { id: number; user_id: number; status: string } | undefined;
  if (!session || session.user_id !== agentUserId || session.status !== 'active') return { ok: false, code: 'binding_mismatch' };
  const counted = (db
    .prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND kind = 'task_progress'")
    .get(session.id) as { n: number }).n;
  if (counted >= CHAT_PROGRESS_MAX_PER_TASK) return { ok: false, code: 'progress_cap' };
  const info = db
    .prepare(
      "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, milestone, task_public_id) VALUES (?, 'system', 'task_progress', ?, 'replied', ?, ?)",
    )
    .run(session.id, frame.content, frame.milestone ?? null, frame.task_id);
  db.prepare("UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?").run(session.id);
  const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatMessageRow;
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
/* ---------- 执行中用户指令注入（T-δ：判定回合 → 人工确认 → task_inject 帧 → 回合边界注入） ---------- */

/** 判定产物 JSON 解析容差上限（unclear 兜底 reason 摘录） */
const VERDICT_FALLBACK_REASON_MAX = 200;
/** 判定回合产物字段截断（判定 prompt 指令值；防御性截断不信模型输出） */
const VERDICT_FIELD_MAX = 500;

/** 判定回合 prompt（独立新会话执行，不 resume 会话）：任务上下文（编号/标题/描述摘录）+ 用户消息
 *  + 严格 JSON 输出指令。意图三分类供人工确认参考（不做自动分流）：task_instruction=任务相关
 *  指令（补充需求/修正，建议注入）；task_question=任务相关提问（在会话内回答即可，建议忽略）；
 *  irrelevant=与任务无关（建议忽略）。 */
export function buildInjectVerdictPrompt(
  task: TaskRow,
  content: string,
  attachments: readonly ChatImageAttachment[] = [],
): string {
  const lines = [
    '【执行中指令判定 · 平台自动追加】',
    `用户正在通过需求沟通会话向你发消息，但会话绑定的任务正在执行中（任务 ${task.public_id}「${task.title}」，状态 ${task.status}）。`,
    '你的职责：只读判定这条用户消息与该任务的关系，输出意图分类判定，供用户确认是否注入正在执行的任务线程。',
    '要求：',
    '1. 可以只读查看项目代码辅助判断（Read/Grep/Glob），但不要修改任何文件、不要执行 git 操作、不要输出平台标记行；',
    '2. 只输出一个 JSON 对象（不要代码围栏、不要任何多余文字）：{"verdict": "<task_instruction|task_question|irrelevant>", "reason": "<一句话判定依据>", "suggestion": "<给用户的一句建议>"}；',
    '3. 分类语义：task_instruction=任务相关指令（补充需求/修正方向，值得注入任务线程）；task_question=任务相关提问（在会话内回答即可，无需注入）；irrelevant=与当前任务无关；',
    '4. 用简体中文；reason/suggestion 各 ≤200 字。',
    '',
    '【任务上下文】',
    `- 编号：${task.public_id}`,
    `- 标题：${task.title}`,
  ];
  const desc = task.description?.trim();
  if (desc) lines.push(`- 描述摘录：${desc.slice(0, SOURCE_CONTEXT_FIELD_MAX)}`);
  if (attachments.length > 0) {
    lines.push(`- 本条消息附带 ${attachments.length} 张图片（已下载到本地路径，见 prompt 开头【参考图片】块）：注入仅传递文本，图片保留在会话内——判定时请 Read 查看后说明图片与任务的关系`);
  }
  lines.push('', '【用户消息】', content);
  return lines.join('\n');
}

/** 判定产物解析：纯 JSON → ```json 围栏 → 首个花括号段三级兜底（同 parseSummaryJson 哲学）；
 *  形状不合/verdict 非法 → {verdict:'unclear'}（reason 摘录原文）——不自动分流，仍出确认按钮交人工 */
export function parseInjectVerdict(text: string): ChatInjectVerdict {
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
    if (typeof obj.verdict !== 'string' || !(CHAT_INJECT_VERDICTS as readonly string[]).includes(obj.verdict)) continue;
    const reason = typeof obj.reason === 'string' ? obj.reason : '';
    const suggestion = typeof obj.suggestion === 'string' ? obj.suggestion : undefined;
    return {
      verdict: obj.verdict as ChatInjectVerdict['verdict'],
      reason: reason.slice(0, VERDICT_FIELD_MAX) || '（判定依据为空）',
      ...(suggestion ? { suggestion: suggestion.slice(0, VERDICT_FIELD_MAX) } : {}),
    };
  }
  return { verdict: 'unclear', reason: text.trim().slice(0, VERDICT_FALLBACK_REASON_MAX) || '（判定回合未产出可解析内容）' };
}

/** 任务线程留痕内容前缀（T-δ 审计：详情时间线可辨识注入来源） */
export const TASK_INJECT_MESSAGE_PREFIX = '【用户注入 · 来自伴随会话】';

/** 注入确认结果：inject=queued + task_inject 派发意图 + 任务线程留痕行（路由层发帧/推 task.message）；
 *  ignore=直接置 ignored（消息仅留会话） */
export type ConfirmInjectResult = ChatServiceResult<{
  message: ChatMessageRow;
  dispatch?: { agentId: number; frame: Record<string, unknown> };
  taskMessage?: { taskPublicId: string; userId: number; row: Record<string, unknown> };
}>;

/**
 * 注入/忽略确认（POST /api/chat/sessions/:id/messages/:messageId/inject）。
 * 守卫链：会话/消息归属（404 语义）→ 消息处于 confirm 态（invalid_state：未判定/已确认/已失败）
 * → inject 分支：活跃绑定任务在（task_not_active：任务已终态——queued 理应由终态钩子置 dropped，
 * 此为竞态兜底）→ pending 频控（inject_cap：queued ≥ TASK_INJECT_PENDING_MAX 拒绝）
 * → 执行 agent 能力（inject_unsupported：无 'inject' cap 的旧 agent 不识别帧，前置拒绝防永卡 queued）。
 * 通过（inject）：置 queued + 任务线程落留痕 comment 行（author=user，meta.injected）+ 返回
 * task_inject 派发意图（agent 离线不拒——queued 为持久真值，hello 重连对账重发）。
 */
export function confirmChatInject(
  db: Database.Database,
  userId: number,
  sessionId: number,
  messageId: number,
  action: 'inject' | 'ignore',
): ConfirmInjectResult {
  const session = getChatSessionRow(db, sessionId, userId);
  if (!session) return { ok: false, code: 'not_found' };
  const msg = db
    .prepare('SELECT * FROM chat_messages WHERE id = ? AND chat_session_id = ?')
    .get(messageId, session.id) as ChatMessageRow | undefined;
  if (!msg || msg.role !== 'user') return { ok: false, code: 'not_found' };
  if (msg.inject_state !== 'confirm') return { ok: false, code: 'invalid_state' };
  if (action === 'ignore') {
    db.prepare("UPDATE chat_messages SET inject_state = 'ignored' WHERE id = ?").run(msg.id);
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?").run(session.id);
    return { ok: true, message: db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(msg.id) as ChatMessageRow };
  }
  const task = activeBoundTaskOf(db, session.id);
  if (!task) return { ok: false, code: 'task_not_active' };
  const queued = (db
    .prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND inject_state = 'queued'")
    .get(session.id) as { n: number }).n;
  if (queued >= TASK_INJECT_PENDING_MAX) return { ok: false, code: 'inject_cap' };
  if (task.agent_id === null) return { ok: false, code: 'inject_unsupported' };
  const agent = db.prepare('SELECT caps_json FROM agents WHERE id = ?').get(task.agent_id) as { caps_json: string | null } | undefined;
  if (!agent || !parseCaps(agent.caps_json).includes('inject')) return { ok: false, code: 'inject_unsupported' };
  let taskMessageRow: Record<string, unknown> | undefined;
  db.transaction(() => {
    db.prepare("UPDATE chat_messages SET inject_state = 'queued' WHERE id = ?").run(msg.id);
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?").run(session.id);
    // 任务线程留痕（审计）：author=user 的 comment；前缀标识注入来源，meta 携带会话/消息寻址
    taskMessageRow = insertMessage(db, {
      task_id: task.id,
      author_type: 'user',
      author_id: userId,
      kind: 'comment',
      content: `${TASK_INJECT_MESSAGE_PREFIX}\n${msg.content}`,
      options: null,
      meta: { injected: true, chat_session_id: session.id, chat_message_id: msg.id },
    }) as unknown as Record<string, unknown>;
  })();
  return {
    ok: true,
    message: db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(msg.id) as ChatMessageRow,
    dispatch: {
      agentId: task.agent_id,
      frame: { type: 'task_inject', task_id: task.public_id, message_id: msg.id, content: buildTaskInjectFrameContent(msg.content) },
    },
    taskMessage:
      taskMessageRow !== undefined ? { taskPublicId: task.public_id, userId: task.user_id, row: taskMessageRow } : undefined,
  };
}

/**
 * task_inject_ack（Agent→Hub 注入状态回执；gateway 调用后据返回消息推 chat.event）：
 * 校验链——任务归属本 agent（not_found）→ 消息行属于该任务绑定会话（not_found）。
 * 状态迁移只前进不后退：injected：queued→injected（幂等：已 injected 原样返回）；dropped：
 * queued→dropped（reason 存 verdict_json.side_note 不动——状态列即语义，UI 出通用文案）；
 * queued：无迁移（等待写入，行原样返回不推帧）。
 */
export function handleTaskInjectAck(
  db: Database.Database,
  frame: { task_id: string; message_id: number; state: string; reason?: string },
  agentUserId: number,
  agentProjectId: number,
  agentId: number,
): ChatServiceResult<{ message: ChatMessageRow }> {
  const task = getTaskByPublicId(db, frame.task_id);
  if (!task || task.user_id !== agentUserId || task.project_id !== agentProjectId || task.agent_id !== agentId) {
    return { ok: false, code: 'not_found' };
  }
  const msg = db
    .prepare('SELECT * FROM chat_messages WHERE id = ? AND chat_session_id = ?')
    .get(frame.message_id, task.chat_session_id) as ChatMessageRow | undefined;
  if (!msg) return { ok: false, code: 'not_found' };
  if (frame.state === 'injected' && msg.inject_state === 'queued') {
    db.prepare("UPDATE chat_messages SET inject_state = 'injected' WHERE id = ?").run(msg.id);
    db.prepare("UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?").run(msg.chat_session_id);
    return { ok: true, message: db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(msg.id) as ChatMessageRow };
  }
  if (frame.state === 'dropped' && msg.inject_state === 'queued') {
    db.prepare("UPDATE chat_messages SET inject_state = 'dropped' WHERE id = ?").run(msg.id);
    return { ok: true, message: db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(msg.id) as ChatMessageRow };
  }
  // queued 回执 / 重复 / 迟到（状态已推进）→ 无迁移；返回行供 gateway 判定是否推帧
  return { ok: true, message: msg };
}

/**
 * 任务终态取消 pending 注入（handleComplete/handleFail/cancelTask/僵尸 failed 收尾调用）：
 * 会话全部 queued 行 → dropped（未送达的注入随任务结束作废）。返回被取消的行（调用方推
 * chat.event 让会话侧「待注入」徽章即时收敛；空数组=无 pending）。
 */
export function dropQueuedInjects(db: Database.Database, chatSessionId: number | null): ChatMessageRow[] {
  if (chatSessionId === null) return [];
  const ids = (
    db.prepare("SELECT id FROM chat_messages WHERE chat_session_id = ? AND inject_state = 'queued'").all(chatSessionId) as Array<{ id: number }>
  ).map((r) => r.id);
  if (ids.length === 0) return [];
  db.prepare("UPDATE chat_messages SET inject_state = 'dropped' WHERE chat_session_id = ? AND inject_state = 'queued'").run(chatSessionId);
  // 返回更新后（dropped）的行：调用方直接推 chat.event，载荷须已是终值
  const marks = ids.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM chat_messages WHERE id IN (${marks}) ORDER BY id ASC`).all(...ids) as ChatMessageRow[];
}

/**
 * 断线对账重发清单（agent hello 重连时）：该 agent 名下任务的全部 queued 注入 → task_inject 帧
 * （agent 按 message_id 幂等去重——已写入项直接重报 ack injected，未写入项经桥持有续传）。
 */
export function queuedInjectFramesForAgent(db: Database.Database, agentId: number): Array<Record<string, unknown>> {
  return db
    .prepare(
      `SELECT t.public_id, m.id AS message_id, m.content FROM chat_messages m
       JOIN tasks t ON t.chat_session_id = m.chat_session_id
       WHERE t.agent_id = ? AND m.inject_state = 'queued'
       ORDER BY m.id ASC LIMIT 100`,
    )
    .all(agentId)
    .map((r) => ({ type: 'task_inject', task_id: (r as { public_id: string }).public_id, message_id: (r as { message_id: number }).message_id, content: buildTaskInjectFrameContent((r as { content: string }).content) }));
}
