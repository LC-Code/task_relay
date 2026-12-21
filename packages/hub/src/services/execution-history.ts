import type Database from 'better-sqlite3';
import { getProject } from '../db/repositories.js';
import type { TaskRow } from '../db/types.js';

/**
 * Hub 级执行记录（T-8）：按项目聚合终态任务（done/failed/cancelled）的执行结果。
 * 两个用途——
 * ① assign prompt 烘入（buildExecutionHistoryBlock）：新会话开局即有「近期做过什么」地图，
 *    不必通读全项目重新探索（新任务 session_id 为 NULL → runner 不 resume，天然零上下文）；
 * ② REST GET /api/projects/:id/executions：Web 侧展示与审计。
 * 数据源= tasks 表既有执行结果列（result_summary/error/commits_json/cost_usd/num_turns），不新增表。
 */

/** prompt 烘入条数（控制 assign prompt 膨胀） */
export const EXEC_PROMPT_LIMIT = 5;
/** REST 默认条数 / 上限 */
export const EXEC_REST_DEFAULT = 10;
export const EXEC_REST_MAX = 50;
/** REST 摘要/错误截断上限 */
const REST_SUMMARY_MAX = 500;
const REST_ERROR_MAX = 200;
/** prompt 单条记录截断（标题/摘要/提交展示数/短 sha 长度） */
const PROMPT_TITLE_MAX = 40;
const PROMPT_SUMMARY_MAX = 80;
const PROMPT_COMMITS_SHOWN = 2;
const SHA_SHORT = 7;

export interface ExecutionRecord {
  id: number;
  public_id: string;
  title: string;
  status: string;
  created_at: string;
  finished_at: string | null;
  cost_usd: number | null;
  num_turns: number | null;
  commits: Array<{ sha: string; message: string }>;
  /** result_summary 截断至 500；无则 null */
  result_summary: string | null;
  /** error 截断至 200；无则 null */
  error: string | null;
}

interface ExecutionRow {
  id: number;
  public_id: string;
  title: string;
  status: string;
  created_at: string;
  finished_at: string | null;
  cost_usd: number | null;
  num_turns: number | null;
  commits_json: string | null;
  result_summary: string | null;
  error: string | null;
}

function parseCommits(json: string | null): Array<{ sha: string; message: string }> {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null && typeof (c as { sha?: unknown }).sha === 'string')
      .map((c) => ({ sha: String(c.sha), message: typeof c.message === 'string' ? c.message : '' }));
  } catch {
    return []; // 坏 JSON 容错为空：记录是补充上下文，不因脏数据阻断
  }
}

const truncate = (s: string | null, max: number): string | null => (s === null ? null : s.slice(0, max));

/** 项目执行记录：仅终态任务、完成时间倒序；非属主项目 → 空数组（IDOR 语义同 getProject） */
export function listProjectExecutions(
  db: Database.Database,
  projectId: number,
  userId: number,
  limit: number = EXEC_PROMPT_LIMIT,
): ExecutionRecord[] {
  if (!getProject(db, projectId, userId)) return [];
  const rows = db
    .prepare(
      `SELECT id, public_id, title, status, created_at, finished_at, cost_usd, num_turns, commits_json, result_summary, error
       FROM tasks
       WHERE project_id = ? AND user_id = ? AND status IN ('done','failed','cancelled') AND finished_at IS NOT NULL
       ORDER BY finished_at DESC, id DESC LIMIT ?`,
    )
    .all(projectId, userId, limit) as ExecutionRow[];
  return rows.map((r) => ({
    id: r.id,
    public_id: r.public_id,
    title: r.title,
    status: r.status,
    created_at: r.created_at,
    finished_at: r.finished_at,
    cost_usd: r.cost_usd,
    num_turns: r.num_turns,
    commits: parseCommits(r.commits_json),
    result_summary: truncate(r.result_summary, REST_SUMMARY_MAX),
    error: truncate(r.error, REST_ERROR_MAX),
  }));
}

const oneLine = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * 执行记录烘入块：块头 + 每任务一行（任务号 · 状态 · 完成日期 · 标题 · 摘要/错误 · 提交短 sha）。
 * excludeIds：接续任务排除源任务等（避免与源摘要块重复）；无记录时返回空串（调用方不烘入）。
 */
export function buildExecutionHistoryBlock(
  db: Database.Database,
  task: TaskRow,
  excludeIds: readonly number[] = [],
): string {
  const records = listProjectExecutions(db, task.project_id, task.user_id, EXEC_PROMPT_LIMIT).filter(
    (r) => r.id !== task.id && !excludeIds.includes(r.id),
  );
  if (records.length === 0) return '';
  const lines = [
    '【项目近期执行记录 · 自动生成】',
    '以下为该项目最近的终态任务（新→旧），展示近期做过什么、改过哪些模块；请据此快速定位相关代码，不要重复已完成的工作：',
  ];
  for (const r of records) {
    const parts = [`- #${r.public_id}`, r.status, (r.finished_at ?? r.created_at).slice(0, 10), oneLine(r.title, PROMPT_TITLE_MAX)];
    const detail = r.status === 'done' ? r.result_summary : (r.error ?? r.result_summary);
    if (detail) parts.push(`${r.status === 'done' ? '摘要' : '错误'}:${oneLine(detail, PROMPT_SUMMARY_MAX)}`);
    if (r.commits.length > 0) {
      const shas = r.commits.slice(0, PROMPT_COMMITS_SHOWN).map((c) => c.sha.slice(0, SHA_SHORT)).join(' ');
      const more = r.commits.length > PROMPT_COMMITS_SHOWN ? ` +${r.commits.length - PROMPT_COMMITS_SHOWN}` : '';
      parts.push(`提交:${shas}${more}`);
    }
    lines.push(parts.join(' · '));
  }
  return lines.join('\n');
}