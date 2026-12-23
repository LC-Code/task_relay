import type Database from 'better-sqlite3';
import {
  CHAT_CONTEXT_MAX_MESSAGES,
  CHAT_CONTEXT_MSG_MAX,
  CHAT_EXPIRE_S,
  CHAT_MESSAGE_CAP,
  CHAT_SESSION_CAP,
  CHAT_SUMMARY_TRANSCRIPT_MESSAGES,
  CHAT_SUMMARY_TRANSCRIPT_MSG_MAX,
  CHAT_TIMEOUT_S,
  TEXT_MAX,
  type ChatMessageDTO,
  type ChatSessionDTO,
} from '@taskrelay/shared';
import { getProject, getTask, getTaskByPublicId } from '../db/repositories.js';
import type { ChatMessageRow, ChatSessionRow, ProjectRow, TaskRow } from '../db/types.js';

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

export function toChatSessionDTO(row: ChatSessionRow): ChatSessionDTO {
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
    created_at: row.created_at,
  };
}

export function getChatSessionRow(db: Database.Database, id: number, userId: number): ChatSessionRow | null {
  return (db.prepare('SELECT * FROM chat_sessions WHERE id = ? AND user_id = ?').get(id, userId) as ChatSessionRow | undefined) ?? null;
}

/* ---------- 会话生命周期 ---------- */

/** 孤儿会话回收窗（小时）：超窗无活动的 active 会话在下次创建时自动关闭（防 cap 死路：
 *  浏览器崩溃/放弃对话框留下的 active 会话不阻塞新沟通） */
const STALE_SESSION_RECLAIM_H = 24;

/** 创建聊天会话（绑定项目；活跃会话上限防孤儿堆积；超窗孤儿会话先回收）。
 *  followupOf（T-编号，可选）：接续任务场景——归属+同项目校验（不存在/他人/跨项目 →
 *  source_not_found，404 语义，与 project 同批前置防半途失败），通过后落库 source_task_id
 *  （内部 id，无 FK 同 tasks.chat_session_id 先例）→ 首轮 prompt 烘入【源任务上下文】块 */
export function createChatSessionForUser(
  db: Database.Database,
  userId: number,
  projectId: number,
  followupOf?: string | null,
): ChatServiceResult<{ session: ChatSessionRow }> {
  if (!getProject(db, projectId, userId)) return { ok: false, code: 'project_not_found' };
  let sourceTaskId: number | null = null;
  if (followupOf) {
    const src = getTaskByPublicId(db, followupOf);
    if (!src || src.user_id !== userId || src.project_id !== projectId) return { ok: false, code: 'source_not_found' };
    sourceTaskId = src.id;
  }
  db.prepare(
    "UPDATE chat_sessions SET status = 'closed', updated_at = datetime('now') WHERE user_id = ? AND status = 'active' AND updated_at < datetime('now', ?)",
  ).run(userId, `-${STALE_SESSION_RECLAIM_H} hours`);
  const active = (db.prepare("SELECT COUNT(*) AS n FROM chat_sessions WHERE user_id = ? AND status = 'active'").get(userId) as { n: number }).n;
  if (active >= CHAT_SESSION_CAP) return { ok: false, code: 'chat_session_cap' };
  const info = db.prepare('INSERT INTO chat_sessions (user_id, project_id, source_task_id) VALUES (?, ?, ?)').run(
    userId,
    projectId,
    sourceTaskId,
  );
  const row = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatSessionRow;
  return { ok: true, session: row };
}

/** 会话关闭（历史只读）：任务创建成功 / 对话框放弃 / 孤儿回收三路径共用 */
export function closeChatSession(db: Database.Database, chatSessionId: number): void {
  db.prepare("UPDATE chat_sessions SET status = 'closed', updated_at = datetime('now') WHERE id = ? AND status = 'active'").run(chatSessionId);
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

/** 会话可发起新回合的前置校验（active / 无 pending / 消息上限）；返回错误码或 null */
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

function buildAssignFrame(session: ChatSessionRow, messageRow: ChatMessageRow, prompt: string, project: ProjectRow | null, resume: string | undefined): ChatDispatch['frame'] {
  return {
    type: 'chat_assign',
    chat_id: session.id,
    message_id: messageRow.id,
    prompt,
    workdir: project?.repo_path ?? '',
    ...(resume ? { session_id: resume } : {}),
    timeout_s: CHAT_TIMEOUT_S,
  };
}

/** 用户消息：落 pending 行 → 组 prompt（首轮烘角色块）→ 返回派发意图 */
export function postChatMessageForUser(
  db: Database.Database,
  userId: number,
  sessionId: number,
  content: string,
  agentId: number,
): ChatServiceResult<{ message: ChatMessageRow; dispatch: ChatDispatch }> {
  const session = getChatSessionRow(db, sessionId, userId);
  if (!session) return { ok: false, code: 'not_found' };
  expireStaleChatTurns(db, session.id);
  const guard = chatTurnGuard(db, session);
  if (guard) return { ok: false, code: guard };
  // 项目必在（chat_sessions.project_id FK ON DELETE CASCADE：项目删除即级联删会话，无悬空路径）
  const project = getProject(db, session.project_id, userId);
  const info = db
    .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', ?, 'pending')")
    .run(session.id, content);
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatMessageRow;
  const prompt = buildChatTurnPrompt(db, session, content, project);
  return {
    ok: true,
    message: row,
    dispatch: { agentId, frame: buildAssignFrame(session, row, prompt, project, session.session_id ?? undefined) },
  };
}

/** 「从对话生成」：落 summarize_request 元回合并返回派发意图（转写直入 prompt，不依赖 resume） */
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

/** 首轮烘角色块（需求沟通助手职责与约束）；后续轮次直发用户消息（resume 会话已含上下文）。
 *  接续场景（session.source_task_id 非空且源任务在库）：角色块改「创建接续任务（接续自 T-n『标题』）」
 *  并烘入【源任务上下文】块——Agent 首轮即掌握源任务信息；悬空 id（任务已不存在）防御性回落普通块 */
export function buildChatTurnPrompt(db: Database.Database, session: ChatSessionRow, content: string, project: ProjectRow | null): string {
  if (session.session_id) return content;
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
    '',
    '【用户消息】',
    content,
  );
  return parts.join('\n');
}

/** 总结回合 prompt：对话转写（最近 N 条）+ 结构化 JSON 输出指令 */
export function buildSummarizePrompt(db: Database.Database, session: ChatSessionRow): string {
  const rows = db
    .prepare(
      "SELECT role, content FROM chat_messages WHERE chat_session_id = ? AND kind = 'message' ORDER BY id DESC LIMIT ?",
    )
    .all(session.id, CHAT_SUMMARY_TRANSCRIPT_MESSAGES) as Array<{ role: string; content: string }>;
  const transcript = rows
    .reverse()
    .map((r) => `[${r.role === 'user' ? '用户' : 'Agent'}] ${r.content.slice(0, CHAT_SUMMARY_TRANSCRIPT_MSG_MAX)}`)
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

/** 需求沟通记录块：总结（如有）+ 最近 N 条对话（每条截断）；无会话/无消息 → null */
export function buildChatContextBlock(db: Database.Database, chatSessionId: number | null, userId: number): string | null {
  if (chatSessionId === null) return null;
  const session = getChatSessionRow(db, chatSessionId, userId);
  if (!session) return null;
  const rows = db
    .prepare("SELECT role, content FROM chat_messages WHERE chat_session_id = ? AND kind = 'message' ORDER BY id DESC LIMIT ?")
    .all(session.id, CHAT_CONTEXT_MAX_MESSAGES) as Array<{ role: string; content: string }>;
  const summary = session.summary_json ? parseSummaryJson(session.summary_json) : null;
  if (rows.length === 0 && !summary) return null;
  const parts: string[] = ['【需求沟通记录 · 自动生成】', '本任务创建前与 Agent 的需求沟通（方案以上方任务描述为准，以下为对话细节供参考）：'];
  if (summary) {
    parts.push(`【沟通总结】${summary.title}`);
    if (summary.description) parts.push(summary.description.slice(0, SUMMARY_DESCRIPTION_MAX));
  }
  if (rows.length > 0) {
    for (const r of rows.reverse()) {
      parts.push(`- [${r.role === 'user' ? '用户' : 'Agent'}] ${r.content.slice(0, CHAT_CONTEXT_MSG_MAX)}`);
    }
  }
  return parts.join('\n');
}