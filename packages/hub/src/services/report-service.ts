import type Database from 'better-sqlite3';
import {
  CHAT_EXPIRE_S,
  REPORT_CHAT_ID_BASE,
  TEXT_MAX,
  isTerminal,
  type ReportSummaryResponse,
  type ReportTaskItem,
  type StatsScope,
  type TaskStatus,
  type WorkReport,
} from '@taskrelay/shared';
import { parseDbTs } from './stats-service.js';
import type { AgentRow, ReportSummaryRow } from '../db/types.js';

/**
 * 工作报告服务（T-138）：按「时间段 × 项目 × Agent」聚合任务为业务向工作报告
 * （四段：抬头总览 / 已完成工作 / 失败与受阻 / 待跟进；不含 token/cost/耗时口径），
 * 并承载 AI 叙述版总结的回合与缓存生命周期。权限裁定/项目归属校验在路由层
 * （stats-routes.ts，沿用统计两级语义），本服务只做数据聚合与回合状态机。
 *
 * AI 总结链路（agent 端零改动）：聚合草稿经 **chat_assign 纯对话通道**派发（agent
 * chat-runner：只读工具硬约束、不动 git、无标记行解析），回传 chat_reply/chat_fail 由
 * gateway 按 chat_id ≥ REPORT_CHAT_ID_BASE 分流到本服务的 handleSummaryReply/Fail——
 * chat_id = 基址 + report_summaries.id、message_id = id（与 chat_sessions 自增空间隔离）。
 * 缓存按 scope_key（筛选指纹）：同键 ready 直接复用；范围变化 = 新键自然重新生成；
 * pending 回合读取/新发时懒过期（CHAT_EXPIRE_S）置 failed{timeout}。
 */

/** 报告聚合入参（范围/权限已在路由层裁定——本服务只做数据聚合） */
export interface ReportQueryInput {
  /** mine=仅 userId 的任务；global=全体（仅管理员可达，路由层强制） */
  scope: StatsScope;
  userId: number;
  /** UTC 日键 'YYYY-MM-DD'（双闭区间，null=该侧不限） */
  from: string | null;
  to: string | null;
  projectId: number | null;
  agentId: number | null;
  /** 时钟注入（测试用）；缺省当前时间 */
  now?: Date;
}

/** 聚合读取的任务行（显式列集——业务向字段，不拖 diff_snapshot 等大列） */
interface ReportTaskRow {
  id: number;
  public_id: string;
  title: string;
  status: string;
  project_id: number;
  agent_id: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  result_summary: string | null;
  error: string | null;
}

const DAY_MS = 86_400_000;

/* ---------- AI 草稿截断保护（prompt 上限 TEXT_MAX；分节条数 + 字段字符双闸） ---------- */

const DRAFT_TITLE_MAX = 120;
const DRAFT_RESULT_MAX = 600;
const DRAFT_ERROR_MAX = 300;
/** 分节收录条数上限（超出截断并注明总数——报告常态远小于此，闸值防极端范围撑爆 prompt） */
const DRAFT_COMPLETED_MAX = 40;
const DRAFT_FAILURES_MAX = 25;
const DRAFT_PENDING_MAX = 30;
/** 草稿全文字符硬闸（含截断注明；正常组装远低于此，闸值保 prompt < TEXT_MAX） */
const DRAFT_CHAR_MAX = 52_000;

/** DB 时间戳 → ISO 展示串（解析失败保留原值——报告行不因脏时间戳崩） */
function isoOf(value: string | null): string | null {
  if (value === null) return null;
  const t = parseDbTs(value);
  return Number.isNaN(t) ? value : new Date(t).toISOString();
}

function truncate(text: string | null, max: number): string | null {
  if (text === null) return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** 任务行 → DTO 条目（项目/Agent 名由调用方批量注入——避免逐行查询） */
function toItem(r: ReportTaskRow, projectName: Map<number, string>, agentName: Map<number, string>): ReportTaskItem {
  return {
    public_id: r.public_id,
    title: r.title,
    status: r.status as TaskStatus,
    project_id: r.project_id,
    project_name: projectName.get(r.project_id) ?? `项目#${r.project_id}`,
    agent_id: r.agent_id,
    agent_name: r.agent_id !== null ? (agentName.get(r.agent_id) ?? null) : null,
    created_at: isoOf(r.created_at) ?? r.created_at,
    started_at: isoOf(r.started_at),
    finished_at: isoOf(r.finished_at),
    result_summary: r.result_summary,
    error: r.error,
  };
}

/** 终态排序键：finished_at 降序（缺失退 created_at 降序——最新在前） */
function byFinishedDesc(a: ReportTaskRow, b: ReportTaskRow): number {
  const fa = parseDbTs(a.finished_at);
  const fb = parseDbTs(b.finished_at);
  const va = Number.isNaN(fa) ? parseDbTs(a.created_at) : fa;
  const vb = Number.isNaN(fb) ? parseDbTs(b.created_at) : fb;
  if (vb !== va) return vb - va;
  return b.id - a.id;
}

/** 非终态排序键：created_at 升序（最早滞留者最前——待跟进视角先处理拖最久的） */
function byCreatedAsc(a: ReportTaskRow, b: ReportTaskRow): number {
  const ca = parseDbTs(a.created_at);
  const cb = parseDbTs(b.created_at);
  if (!Number.isNaN(ca) && !Number.isNaN(cb) && ca !== cb) return ca - cb;
  return a.id - b.id;
}

/** 聚合主入口：返回完整 WorkReport（DTO 契约见 shared/report.ts） */
export function buildWorkReport(db: Database.Database, input: ReportQueryInput): WorkReport {
  const now = input.now ?? new Date();
  const fromMs = input.from !== null ? Date.parse(`${input.from}T00:00:00Z`) : null;
  // to 双闭：窗口右界 = to 日次日 00:00（不含）
  const toEndMs = input.to !== null ? Date.parse(`${input.to}T00:00:00Z`) + DAY_MS : null;

  const where: string[] = ["kind = 'task'"];
  const params: unknown[] = [];
  if (input.scope === 'mine') {
    where.push('user_id = ?');
    params.push(input.userId);
  }
  if (input.projectId !== null) {
    where.push('project_id = ?');
    params.push(input.projectId);
  }
  if (input.agentId !== null) {
    where.push('agent_id = ?');
    params.push(input.agentId);
  }
  const rows = db
    .prepare(
      `SELECT id, public_id, title, status, project_id, agent_id, created_at, started_at, finished_at,
              result_summary, error
       FROM tasks WHERE ${where.join(' AND ')}`,
    )
    .all(...params) as ReportTaskRow[];
  // 时间窗在 JS（DB 时间戳双格式归一，与 stats-service 同口径：created_at 队列）
  const cohort = rows.filter((r) => {
    const t = parseDbTs(r.created_at);
    if (Number.isNaN(t)) return false;
    if (fromMs !== null && t < fromMs) return false;
    if (toEndMs !== null && t >= toEndMs) return false;
    return true;
  });

  // 四段分类（终止态三分类 + 非终态全部入待跟进；archived 计入——报告=工作全景）
  const completedRows: ReportTaskRow[] = [];
  const failureRows: ReportTaskRow[] = [];
  const pendingRows: ReportTaskRow[] = [];
  const overview = { total: cohort.length, done: 0, failed: 0, cancelled: 0, running: 0, waiting_confirm: 0, queued: 0, other: 0 };
  for (const r of cohort) {
    if (r.status === 'done') {
      overview.done++;
      completedRows.push(r);
    } else if (r.status === 'failed') {
      overview.failed++;
      failureRows.push(r);
    } else if (r.status === 'cancelled') {
      overview.cancelled++;
      failureRows.push(r);
    } else if (isTerminal(r.status as TaskStatus)) {
      // 防御：TASK_STATUSES 新增终止态时归失败段（不静默丢失）
      overview.other++;
      failureRows.push(r);
    } else {
      if (r.status === 'running') overview.running++;
      else if (r.status === 'waiting_confirm') overview.waiting_confirm++;
      else if (r.status === 'pending' || r.status === 'assigned') overview.queued++;
      else overview.other++;
      pendingRows.push(r);
    }
  }
  completedRows.sort(byFinishedDesc);
  failureRows.sort(byFinishedDesc);
  pendingRows.sort(byCreatedAsc);

  // 项目/Agent 名批量注入（悬空引用防御：项目缺失 id 占位、Agent 缺失 null）
  const projectIds = [...new Set(cohort.map((r) => r.project_id))];
  const agentIds = [...new Set(cohort.map((r) => (r.agent_id !== null ? r.agent_id : null)))].filter((v): v is number => v !== null);
  const projectName = new Map<number, string>();
  if (projectIds.length > 0) {
    const ph = projectIds.map(() => '?').join(',');
    for (const p of db.prepare(`SELECT id, name FROM projects WHERE id IN (${ph})`).all(...projectIds) as Array<{ id: number; name: string }>) {
      projectName.set(p.id, p.name);
    }
  }
  const agentName = new Map<number, string>();
  if (agentIds.length > 0) {
    const ph = agentIds.map(() => '?').join(',');
    for (const a of db.prepare(`SELECT id, name FROM agents WHERE id IN (${ph})`).all(...agentIds) as Array<{ id: number; name: string }>) {
      agentName.set(a.id, a.name);
    }
  }

  return {
    scope: input.scope,
    from: input.from,
    to: input.to,
    project_id: input.projectId,
    agent_id: input.agentId,
    generated_at: now.toISOString(),
    overview,
    completed: completedRows.map((r) => toItem(r, projectName, agentName)),
    failures: failureRows.map((r) => toItem(r, projectName, agentName)),
    pending: pendingRows.map((r) => toItem(r, projectName, agentName)),
  };
}

/* ---------- AI 总结：草稿与 prompt 组装 ---------- */

/** 范围说明行（草稿抬头与 prompt 共用；缺省维度显示「全部」） */
export function rangeLabelOf(input: ReportQueryInput): string {
  const span = input.from !== null && input.to !== null ? `${input.from} ~ ${input.to}` : input.from !== null ? `${input.from} 起` : input.to !== null ? `截至 ${input.to}` : '全部时间';
  const project = input.projectId !== null ? ` · 项目 #${input.projectId}` : ' · 全部项目';
  const agent = input.agentId !== null ? ` · Agent #${input.agentId}` : '';
  return `${span}${project}${agent}`;
}

function draftItemLines(items: readonly ReportTaskItem[], limit: number, total: number): string[] {
  const lines: string[] = [];
  if (total > limit) lines.push(`（本段共 ${total} 项，截断展示前 ${limit} 项）`);
  for (const item of items.slice(0, limit)) {
    lines.push(`### ${item.public_id} · ${truncate(item.title, DRAFT_TITLE_MAX) ?? item.title}（${item.status}）`);
    const meta = [`项目：${item.project_name}`];
    if (item.agent_name !== null) meta.push(`Agent：${item.agent_name}`);
    if (item.finished_at !== null) meta.push(`完成：${item.finished_at.slice(0, 10)}`);
    lines.push(`- ${meta.join(' · ')}`);
    if (item.result_summary !== null) {
      const summary = truncate(item.result_summary, DRAFT_RESULT_MAX);
      if (summary !== null) lines.push(`结果摘要：${summary}`);
    }
    if (item.error !== null) {
      const err = truncate(item.error, DRAFT_ERROR_MAX);
      if (err !== null) lines.push(`错误原因：${err}`);
    }
    lines.push('');
  }
  return lines;
}

/** 结构化草稿序列化（AI 叙述版输入）：抬头总览 + 三段任务清单（截断保护双闸） */
export function buildSummaryDraft(report: WorkReport): string {
  const o = report.overview;
  const lines = [
    '# 工作报告草稿（结构聚合）',
    `范围：${rangeLabelOf({ scope: report.scope, userId: 0, from: report.from, to: report.to, projectId: report.project_id, agentId: report.agent_id })}`,
    `总览：共 ${o.total} 项——完成 ${o.done}、失败 ${o.failed}、取消 ${o.cancelled}、待确认 ${o.waiting_confirm}、执行中 ${o.running}、排队 ${o.queued}、其他 ${o.other}`,
    '',
    '## 一、已完成工作',
    ...draftItemLines(report.completed, DRAFT_COMPLETED_MAX, report.completed.length),
    '## 二、失败与受阻',
    ...draftItemLines(report.failures, DRAFT_FAILURES_MAX, report.failures.length),
    '## 三、待跟进',
    ...draftItemLines(report.pending, DRAFT_PENDING_MAX, report.pending.length),
  ];
  let draft = lines.join('\n');
  if (draft.length > DRAFT_CHAR_MAX) {
    draft = `${draft.slice(0, DRAFT_CHAR_MAX)}\n\n（草稿超长截断：以上为报告主要内容）`;
  }
  return draft;
}

/** AI 总结回合 prompt：角色与输出约束（叙述正文改写指令）+ 结构化草稿 */
export function buildSummaryPrompt(report: WorkReport): string {
  return [
    '【工作报告 AI 总结 · 平台自动追加】',
    '以下是一份系统工作报告的结构化草稿（范围 + 任务清单 + 结果摘要）。请把它改写成一份面向阅读者（如领导/业务方）的工作总结叙述正文。',
    '要求：',
    '1. 用简体中文，直接以 Markdown 叙述输出；结构建议：## 总体进展 → ## 重点工作 → ## 问题与受阻 → ## 待跟进事项（小标题可按内容酌情调整）；',
    '2. 有提炼、有主次：按项目/主题归纳合并，引用具体任务的成果与数据，不要逐条复述清单；',
    '3. 只依据草稿内容撰写，不要虚构、不要臆测草稿中没有的信息；',
    '4. 篇幅 ≤1500 字；不要输出 TASK_RELAY_FILE / TASK_RELAY_ASK 等平台标记行；不要输出 ```svg 围栏代码块；',
    '5. 只输出叙述正文本身，不要把整体包裹在代码围栏中。',
    '',
    '【报告草稿】',
    buildSummaryDraft(report),
  ].join('\n');
}

/* ---------- AI 总结：缓存与回合状态机 ---------- */

/** 缓存键：筛选范围指纹（同 user 内唯一裁定命中；范围变化 = 新键） */
export function scopeKeyOf(input: ReportQueryInput): string {
  return [input.scope, input.from ?? '', input.to ?? '', input.projectId ?? '', input.agentId ?? ''].join('|');
}

/** 同键最新总结行（无 → null） */
export function latestSummaryRow(db: Database.Database, userId: number, scopeKey: string): ReportSummaryRow | null {
  const row = db
    .prepare('SELECT * FROM report_summaries WHERE user_id = ? AND scope_key = ? ORDER BY id DESC LIMIT 1')
    .get(userId, scopeKey) as ReportSummaryRow | undefined;
  return row ?? null;
}

/** 懒过期：超时 pending 回合置 failed{timeout}（与聊天回合 CHAT_EXPIRE_S 同 semantics；读取/新发时调用） */
export function expireStaleReportSummaries(db: Database.Database): number {
  const info = db
    .prepare(
      "UPDATE report_summaries SET status = 'failed', error = 'timeout', updated_at = datetime('now') WHERE status = 'pending' AND created_at < datetime('now', ?)",
    )
    .run(`-${CHAT_EXPIRE_S} seconds`);
  return info.changes;
}

/** 派发候选：属主在线 Agent id 列表（projectId 缺省=不限项目；连接存活由路由层复核） */
export function listOnlineSummaryAgentIds(db: Database.Database, userId: number, projectId: number | null): number[] {
  const where = ['user_id = ?', "status = 'online'"];
  const params: unknown[] = [userId];
  if (projectId !== null) {
    where.push('project_id = ?');
    params.push(projectId);
  }
  const rows = db.prepare(`SELECT id FROM agents WHERE ${where.join(' AND ')} ORDER BY id`).all(...params) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

/** 开启/复用总结回合：同键已有行复用（重置 pending、刷新时间），无则插入；返回行 + chat_assign 派发帧 */
export function beginSummaryTurn(
  db: Database.Database,
  input: {
    userId: number;
    scopeKey: string;
    filters: ReportQueryInput;
    agent: AgentRow;
    prompt: string;
    workdir: string;
  },
): { row: ReportSummaryRow; frame: Record<string, unknown> } {
  const existing = latestSummaryRow(db, input.userId, input.scopeKey);
  const f = input.filters;
  if (existing !== null) {
    db.prepare(
      `UPDATE report_summaries SET scope = ?, from_day = ?, to_day = ?, project_id = ?, agent_id = ?,
              dispatch_agent_id = ?, status = 'pending', result = NULL, error = NULL,
              created_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ?`,
    ).run(f.scope, f.from, f.to, f.projectId, f.agentId, input.agent.id, existing.id);
  } else {
    db.prepare(
      `INSERT INTO report_summaries (user_id, scope_key, scope, from_day, to_day, project_id, agent_id, dispatch_agent_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    ).run(input.userId, input.scopeKey, f.scope, f.from, f.to, f.projectId, f.agentId, input.agent.id);
  }
  const row = db.prepare('SELECT * FROM report_summaries WHERE user_id = ? AND scope_key = ? ORDER BY id DESC LIMIT 1').get(
    input.userId,
    input.scopeKey,
  ) as ReportSummaryRow;
  return {
    row,
    frame: {
      type: 'chat_assign',
      chat_id: REPORT_CHAT_ID_BASE + row.id,
      message_id: row.id,
      prompt: input.prompt,
      workdir: input.workdir,
    },
  };
}

/** chat_reply 分流（gateway：chat_id ≥ REPORT_CHAT_ID_BASE）：归属校验（派发 Agent + 属主）→ ready 落正文。
 *  空正文 → failed{empty_result}（与聊天通道同语义——空叙述无意义）。 */
export function handleSummaryReply(
  db: Database.Database,
  frame: { message_id: number; result: string },
  agentId: number,
  agentUserId: number,
): { ok: true; row: ReportSummaryRow } | { ok: false; code: 'not_found' | 'stale' } {
  const row = db.prepare('SELECT * FROM report_summaries WHERE id = ?').get(frame.message_id) as ReportSummaryRow | undefined;
  if (!row || row.dispatch_agent_id !== agentId || row.user_id !== agentUserId) return { ok: false, code: 'not_found' };
  if (row.status !== 'pending') return { ok: false, code: 'stale' };
  const text = frame.result.trim();
  if (text === '') {
    db.prepare("UPDATE report_summaries SET status = 'failed', error = 'empty_result', updated_at = datetime('now') WHERE id = ?").run(row.id);
  } else {
    db.prepare(
      "UPDATE report_summaries SET status = 'ready', result = ?, error = NULL, updated_at = datetime('now') WHERE id = ?",
    ).run(text, row.id);
  }
  const settled = db.prepare('SELECT * FROM report_summaries WHERE id = ?').get(row.id) as ReportSummaryRow;
  return { ok: true, row: settled };
}

/** chat_fail 分流：pending 回合 → failed{reason}（detail 只入日志不落库——error 列存枚举码） */
export function handleSummaryFail(
  db: Database.Database,
  frame: { message_id: number; reason: string },
  agentId: number,
  agentUserId: number,
): { ok: true; row: ReportSummaryRow } | { ok: false; code: 'not_found' | 'stale' } {
  const row = db.prepare('SELECT * FROM report_summaries WHERE id = ?').get(frame.message_id) as ReportSummaryRow | undefined;
  if (!row || row.dispatch_agent_id !== agentId || row.user_id !== agentUserId) return { ok: false, code: 'not_found' };
  if (row.status !== 'pending') return { ok: false, code: 'stale' };
  db.prepare("UPDATE report_summaries SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ?").run(frame.reason, row.id);
  const settled = db.prepare('SELECT * FROM report_summaries WHERE id = ?').get(row.id) as ReportSummaryRow;
  return { ok: true, row: settled };
}

/** 总结行 → DTO（null 行 = none 状态；筛选回显取入参——行内快照列同值） */
export function toSummaryResponse(row: ReportSummaryRow | null, input: ReportQueryInput): ReportSummaryResponse {
  const base = {
    scope: input.scope,
    from: input.from,
    to: input.to,
    project_id: input.projectId,
    agent_id: input.agentId,
  };
  if (row === null) return { ...base, status: 'none', summary: null, error: null, generated_at: null };
  const updatedAt = parseDbTs(row.updated_at);
  return {
    ...base,
    status: row.status,
    summary: row.status === 'ready' ? row.result : null,
    error: row.status === 'failed' ? row.error : null,
    generated_at: row.status === 'ready' && !Number.isNaN(updatedAt) ? new Date(updatedAt).toISOString() : null,
  };
}

/** prompt 防御闸：超长截断（草稿双闸之外的最后保险——chat_assign.prompt 上限 TEXT_MAX） */
export function fitPrompt(prompt: string): string {
  return prompt.length > TEXT_MAX - 1024 ? prompt.slice(0, TEXT_MAX - 1024) : prompt;
}