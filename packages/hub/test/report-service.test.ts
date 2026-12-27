/**
 * 工作报告服务单测（T-138）：buildWorkReport 四段结构与筛选口径（时间窗双闭/单日、
 * scope/项目/Agent 过滤、archived 计入、排序）、AI 总结草稿与 prompt 组装（截断保护）、
 * 总结回合状态机（开启/复用/回传/失败/懒过期/缓存键/DTO 契约）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { REPORT_CHAT_ID_BASE, TEXT_MAX, WorkReportSchema } from '@taskrelay/shared';
import { openDatabase, type HubDb } from '../src/db/index.js';
import * as reportService from '../src/services/report-service.js';
import type { AgentRow } from '../src/db/types.js';

let hub: HubDb;
let db: Database.Database;
let dir: string;

interface TaskSeed {
  id: number;
  status: string;
  created_at: string;
  user_id?: number;
  project_id?: number;
  agent_id?: number | null;
  title?: string;
  started_at?: string | null;
  finished_at?: string | null;
  archived_at?: string | null;
  result_summary?: string | null;
  error?: string | null;
}

function insertTask(s: TaskSeed): void {
  db.prepare(
    `INSERT INTO tasks (id, public_id, user_id, project_id, agent_id, title, status, created_at,
       started_at, finished_at, archived_at, result_summary, error, auto_commit_push)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    s.id,
    `T-${s.id}`,
    s.user_id ?? 1,
    s.project_id ?? 1,
    s.agent_id ?? null,
    s.title ?? `task-${s.id}`,
    s.status,
    s.created_at,
    s.started_at ?? null,
    s.finished_at ?? null,
    s.archived_at ?? null,
    s.result_summary ?? null,
    s.error ?? null,
  );
}

function insertAgent(id: number, userId: number, projectId: number, name: string): void {
  db.prepare(
    `INSERT INTO agents (id, user_id, project_id, name, token_hash, key_mask, status, repo_path)
     VALUES (?, ?, ?, ?, ?, ?, 'online', ?)`,
  ).run(id, userId, projectId, name, `hash-${id}`, 'mask', `/w/${name}`);
}

function report(over: Partial<reportService.ReportQueryInput> = {}) {
  return reportService.buildWorkReport(db, { scope: 'mine', userId: 1, from: null, to: null, projectId: null, agentId: null, ...over });
}

const AGENT: AgentRow = {
  id: 1,
  user_id: 1,
  project_id: 1,
  name: 'agent-one',
  description: null,
  location: null,
  executor_type: 'claude',
  token_hash: 'hash-1',
  token_enc: null,
  workdir: null,
  permission_mode: 'bypass',
  install_config_enc: null,
  key_mask: 'mask',
  allowed_workdirs: '[]',
  repo_path: '/w/agent-one',
  repo_path_self: null,
  repo_path_warnings: null,
  max_concurrency: 1,
  status: 'online',
  last_seen_at: null,
  version: null,
  caps_json: null,
  upgrade_state: null,
  upgrade_state_json: null,
  done_count: 0,
  created_at: '2026-12-01 00:00:00',
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tr-report-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
  db.prepare("INSERT INTO users (id, email, password_hash, name, role, status) VALUES (1, 'a@b.co', 'x', 'A', 'user', 'active')").run();
  db.prepare("INSERT INTO users (id, email, password_hash, name, role, status) VALUES (2, 'b@b.co', 'x', 'B', 'admin', 'active')").run();
  db.prepare("INSERT INTO projects (id, user_id, name, repo_path, base_branch) VALUES (1, 1, 'proj-one', '/w1', 'm')").run();
  db.prepare("INSERT INTO projects (id, user_id, name, repo_path, base_branch) VALUES (2, 1, 'proj-two', '/w2', 'm')").run();
  insertAgent(1, 1, 1, 'agent-one');
  insertAgent(2, 1, 2, 'agent-two');
});

afterAll(() => {
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM report_summaries').run();
});

describe('buildWorkReport 四段结构与口径', () => {
  it('done→已完成（含 result_summary）、failed/cancelled→失败与受阻、非终态→待跟进', () => {
    insertTask({ id: 1, status: 'done', created_at: '2026-12-20T01:00:00.000Z', finished_at: '2026-12-20T02:00:00.000Z', result_summary: '### 结论\n完成改版' });
    insertTask({ id: 2, status: 'failed', created_at: '2026-12-21T01:00:00.000Z', finished_at: '2026-12-21T02:00:00.000Z', error: 'idle_timeout: 静默超限' });
    insertTask({ id: 3, status: 'cancelled', created_at: '2026-12-22T01:00:00.000Z', finished_at: '2026-12-22T02:00:00.000Z' });
    insertTask({ id: 4, status: 'running', created_at: '2026-12-23T01:00:00.000Z' });
    insertTask({ id: 5, status: 'waiting_confirm', created_at: '2026-12-23T03:00:00.000Z' });
    insertTask({ id: 6, status: 'pending', created_at: '2026-12-23T02:00:00.000Z' });
    insertTask({ id: 7, status: 'interrupted', created_at: '2026-12-23T04:00:00.000Z' });

    const r = report();
    expect(WorkReportSchema.parse(r)).toEqual(r);
    expect(r.overview).toEqual({ total: 7, done: 1, failed: 1, cancelled: 1, running: 1, waiting_confirm: 1, queued: 1, other: 1 });
    expect(r.completed.map((t) => t.public_id)).toEqual(['T-1']);
    expect(r.completed[0]!.result_summary).toContain('完成改版');
    expect(r.failures.map((t) => t.public_id).sort()).toEqual(['T-2', 'T-3']);
    expect(r.failures.find((t) => t.public_id === 'T-2')!.error).toContain('idle_timeout');
    // 待跟进 = 全部非终态（created_at 升序：最早滞留最前）
    expect(r.pending.map((t) => t.public_id)).toEqual(['T-4', 'T-6', 'T-5', 'T-7']);
  });

  it('已完成按 finished_at 降序（缺失退 created_at）、archived 计入（报告=工作全景）', () => {
    insertTask({ id: 1, status: 'done', created_at: '2026-12-20T01:00:00.000Z', finished_at: '2026-12-20T02:00:00.000Z' });
    insertTask({ id: 2, status: 'done', created_at: '2026-12-21T01:00:00.000Z', finished_at: '2026-12-21T05:00:00.000Z' });
    insertTask({ id: 3, status: 'done', created_at: '2026-12-22T01:00:00.000Z', archived_at: '2026-12-25T00:00:00.000Z' });
    const r = report();
    expect(r.completed.map((t) => t.public_id)).toEqual(['T-3', 'T-2', 'T-1']);
    expect(r.overview.total).toBe(3);
  });

  it('时间窗双闭区间与单日；缺省侧不限；SQLite datetime 双格式归一', () => {
    insertTask({ id: 1, status: 'done', created_at: '2026-12-20T00:00:00.000Z' }); // from 边界（含）
    insertTask({ id: 2, status: 'done', created_at: '2026-12-25 23:59:59' }); // to 日整天（含，SQLite 格式）
    insertTask({ id: 3, status: 'done', created_at: '2026-12-26T00:00:00.000Z' }); // to+1day 00:00（不含）
    insertTask({ id: 4, status: 'done', created_at: '2026-12-19T23:59:59.000Z' }); // from 前（不含）
    const ranged = report({ from: '2026-12-20', to: '2026-12-25' });
    expect(ranged.completed.map((t) => t.public_id).sort()).toEqual(['T-1', 'T-2']);
    // 单日（from==to）
    const single = report({ from: '2026-12-20', to: '2026-12-20' });
    expect(single.completed.map((t) => t.public_id)).toEqual(['T-1']);
    // 单侧缺省（to-only：12-19 与 12-20 的任务都入窗——「截至 12-20」含更早）
    expect(report({ from: '2026-12-25' }).completed.map((t) => t.public_id).sort()).toEqual(['T-2', 'T-3']);
    expect(report({ to: '2026-12-20' }).completed.map((t) => t.public_id)).toEqual(['T-1', 'T-4']);
    // 无过滤 = 全部
    expect(report().overview.total).toBe(4);
  });

  it('scope mine/global、项目与 Agent 过滤、名称注入', () => {
    insertTask({ id: 1, status: 'done', created_at: '2026-12-20T01:00:00.000Z', user_id: 1, project_id: 1, agent_id: 1 });
    insertTask({ id: 2, status: 'done', created_at: '2026-12-20T01:00:00.000Z', user_id: 2, project_id: 2, agent_id: 2 });
    insertTask({ id: 3, status: 'done', created_at: '2026-12-20T01:00:00.000Z', user_id: 1, project_id: 2, agent_id: null });

    const mine = report();
    expect(mine.overview.total).toBe(2);
    expect(mine.completed[0]!.project_name).toBeTruthy();
    expect(mine.scope).toBe('mine');
    const global = report({ scope: 'global', userId: 1 });
    expect(global.overview.total).toBe(3);
    // 项目过滤
    expect(report({ projectId: 2 }).completed.map((t) => t.public_id)).toEqual(['T-3']);
    expect(report({ projectId: 2 }).completed[0]!.project_name).toBe('proj-two');
    // Agent 过滤（agent_id NULL 的任务不入）
    expect(report({ agentId: 1 }).completed.map((t) => t.public_id)).toEqual(['T-1']);
    expect(report({ agentId: 1 }).completed[0]!.agent_name).toBe('agent-one');
    const noAgent = report({ projectId: 2 }).completed.find((t) => t.public_id === 'T-3')!;
    expect(noAgent.agent_id).toBeNull();
    expect(noAgent.agent_name).toBeNull();
  });

  it('空库 → 全零空段、DTO 契约通过', () => {
    const r = report();
    expect(WorkReportSchema.parse(r)).toEqual(r);
    expect(r.overview.total).toBe(0);
    expect(r.completed).toEqual([]);
    expect(r.failures).toEqual([]);
    expect(r.pending).toEqual([]);
    expect(r.generated_at).toMatch(/^\d{4}-/);
  });
});

describe('AI 总结草稿与 prompt', () => {
  it('草稿含范围/总览/三段清单与结果摘要；超长字段截断', () => {
    insertTask({ id: 1, status: 'done', created_at: '2026-12-20T01:00:00.000Z', agent_id: 1, result_summary: 'x'.repeat(900) });
    insertTask({ id: 2, status: 'failed', created_at: '2026-12-21T01:00:00.000Z', error: 'e'.repeat(500) });
    const r = report({ from: '2026-12-20', to: '2026-12-21' });
    const draft = reportService.buildSummaryDraft(r);
    expect(draft).toContain('# 工作报告草稿');
    expect(draft).toContain('2026-12-20 ~ 2026-12-21');
    expect(draft).toContain('完成 1、失败 1');
    expect(draft).toContain('## 一、已完成工作');
    expect(draft).toContain('### T-1 · task-1（done）');
    expect(draft).toContain('结果摘要：');
    expect(draft).toContain('## 二、失败与受阻');
    expect(draft).toContain('错误原因：');
    expect(draft).toContain('## 三、待跟进');
    // 字段截断（600/300 上限 + 省略号）
    const summaryLine = draft.split('\n').find((l) => l.startsWith('结果摘要：'))!;
    expect(summaryLine.length).toBeLessThan(650);
    expect(summaryLine.endsWith('…')).toBe(true);
    const prompt = reportService.buildSummaryPrompt(r);
    expect(prompt).toContain('【工作报告 AI 总结 · 平台自动追加】');
    expect(prompt).toContain('面向阅读者');
    expect(prompt).toContain(draft.slice(0, 100));
  });

  it('分节超条数上限 → 截断注明总数', () => {
    for (let i = 1; i <= 41; i++) insertTask({ id: i, status: 'done', created_at: `2026-12-${String(((i - 1) % 28) + 1).padStart(2, '0')}T01:00:00.000Z` });
    const draft = reportService.buildSummaryDraft(report());
    expect(draft).toContain('本段共 41 项，截断展示前 40 项');
    // 已完成段恰收录 40 条（本 seed 失败/待跟进去零——'### T-' 全量计数即该段条数）
    expect((draft.match(/### T-/g) ?? []).length).toBe(40);
  });

  it('fitPrompt：短文本原样、超长截断至上限内', () => {
    expect(reportService.fitPrompt('abc')).toBe('abc');
    const long = 'x'.repeat(TEXT_MAX + 100);
    expect(reportService.fitPrompt(long).length).toBe(TEXT_MAX - 1024);
  });

  it('scopeKeyOf：范围变化 = 新键；同筛选同键', () => {
    const base = { scope: 'mine' as const, userId: 1, from: '2026-12-20', to: '2026-12-25', projectId: null, agentId: null };
    expect(reportService.scopeKeyOf(base)).toBe(reportService.scopeKeyOf({ ...base }));
    expect(reportService.scopeKeyOf(base)).not.toBe(reportService.scopeKeyOf({ ...base, to: '2026-12-26' }));
    expect(reportService.scopeKeyOf(base)).not.toBe(reportService.scopeKeyOf({ ...base, projectId: 3 }));
    expect(reportService.scopeKeyOf(base)).not.toBe(reportService.scopeKeyOf({ ...base, agentId: 2 }));
    expect(reportService.scopeKeyOf(base)).not.toBe(reportService.scopeKeyOf({ ...base, scope: 'global' }));
  });
});

describe('AI 总结回合状态机', () => {
  const filters = { scope: 'mine' as const, userId: 1, from: '2026-12-20', to: '2026-12-25', projectId: null, agentId: null };

  it('beginSummaryTurn 新插 → pending 行 + chat_assign 帧（chat_id=基址+id）', () => {
    const { row, frame } = reportService.beginSummaryTurn(db, {
      userId: 1,
      scopeKey: reportService.scopeKeyOf(filters),
      filters,
      agent: AGENT,
      prompt: 'p',
      workdir: '/w/agent-one',
    });
    expect(row.status).toBe('pending');
    expect(row.dispatch_agent_id).toBe(1);
    expect(frame).toEqual({ type: 'chat_assign', chat_id: REPORT_CHAT_ID_BASE + row.id, message_id: row.id, prompt: 'p', workdir: '/w/agent-one' });
    expect(frame.chat_id).toBeGreaterThanOrEqual(REPORT_CHAT_ID_BASE);
  });

  it('失败后重新生成 → 同键行复用（同 id 重置 pending、清产物）', () => {
    const key = reportService.scopeKeyOf(filters);
    const first = reportService.beginSummaryTurn(db, { userId: 1, scopeKey: key, filters, agent: AGENT, prompt: 'p1', workdir: '/w' });
    reportService.handleSummaryFail(db, { message_id: first.row.id, reason: 'executor_error' }, 1, 1);
    const second = reportService.beginSummaryTurn(db, { userId: 1, scopeKey: key, filters, agent: AGENT, prompt: 'p2', workdir: '/w' });
    expect(second.row.id).toBe(first.row.id);
    expect(second.row.status).toBe('pending');
    expect(second.row.error).toBeNull();
    expect(second.frame.chat_id).toBe(REPORT_CHAT_ID_BASE + first.row.id);
  });

  it('handleSummaryReply：ready 落正文（trim）；归属不符 not_found；已消解 stale；空正文 failed', () => {
    const key = reportService.scopeKeyOf(filters);
    const { row } = reportService.beginSummaryTurn(db, { userId: 1, scopeKey: key, filters, agent: AGENT, prompt: 'p', workdir: '/w' });
    // 他人 agent / 他人属主回传 → not_found
    expect(reportService.handleSummaryReply(db, { message_id: row.id, result: 'x' }, 99, 1)).toEqual({ ok: false, code: 'not_found' });
    expect(reportService.handleSummaryReply(db, { message_id: row.id, result: 'x' }, 1, 2)).toEqual({ ok: false, code: 'not_found' });
    // 正常回传 → ready（正文 trim）
    const ok = reportService.handleSummaryReply(db, { message_id: row.id, result: '  叙述正文  ' }, 1, 1);
    expect(ok.ok).toBe(true);
    expect(ok.ok && ok.row.status).toBe('ready');
    expect(ok.ok && ok.row.result).toBe('叙述正文');
    // 重复/迟到回传 → stale
    expect(reportService.handleSummaryReply(db, { message_id: row.id, result: 'y' }, 1, 1)).toEqual({ ok: false, code: 'stale' });
    // 空正文 → failed{empty_result}
    const key2 = reportService.scopeKeyOf({ ...filters, from: '2026-11-01' });
    const second = reportService.beginSummaryTurn(db, { userId: 1, scopeKey: key2, filters: { ...filters, from: '2026-11-01' }, agent: AGENT, prompt: 'p', workdir: '/w' });
    const empty = reportService.handleSummaryReply(db, { message_id: second.row.id, result: '   ' }, 1, 1);
    expect(empty.ok && empty.row.status).toBe('failed');
    expect(empty.ok && empty.row.error).toBe('empty_result');
  });

  it('handleSummaryFail：pending → failed{reason}；回传后 stale', () => {
    const key = reportService.scopeKeyOf(filters);
    const { row } = reportService.beginSummaryTurn(db, { userId: 1, scopeKey: key, filters, agent: AGENT, prompt: 'p', workdir: '/w' });
    const res = reportService.handleSummaryFail(db, { message_id: row.id, reason: 'idle_timeout' }, 1, 1);
    expect(res.ok && res.row.status).toBe('failed');
    expect(res.ok && res.row.error).toBe('idle_timeout');
    expect(reportService.handleSummaryFail(db, { message_id: row.id, reason: 'busy' }, 1, 1)).toEqual({ ok: false, code: 'stale' });
    expect(reportService.handleSummaryFail(db, { message_id: row.id, reason: 'busy' }, 2, 1)).toEqual({ ok: false, code: 'not_found' });
  });

  it('懒过期：超时 pending → failed{timeout}；新 pending 不动', () => {
    const key = reportService.scopeKeyOf(filters);
    const { row } = reportService.beginSummaryTurn(db, { userId: 1, scopeKey: key, filters, agent: AGENT, prompt: 'p', workdir: '/w' });
    db.prepare("UPDATE report_summaries SET created_at = datetime('now', '-3600 seconds') WHERE id = ?").run(row.id);
    expect(reportService.expireStaleReportSummaries(db)).toBe(1);
    const expired = db.prepare('SELECT status, error FROM report_summaries WHERE id = ?').get(row.id) as { status: string; error: string };
    expect(expired).toEqual({ status: 'failed', error: 'timeout' });
  });

  it('toSummaryResponse：none/ready/failed/pending 四态形态', () => {
    expect(reportService.toSummaryResponse(null, filters)).toEqual({
      scope: 'mine',
      from: '2026-12-20',
      to: '2026-12-25',
      project_id: null,
      agent_id: null,
      status: 'none',
      summary: null,
      error: null,
      generated_at: null,
    });
    const key = reportService.scopeKeyOf(filters);
    const { row } = reportService.beginSummaryTurn(db, { userId: 1, scopeKey: key, filters, agent: AGENT, prompt: 'p', workdir: '/w' });
    expect(reportService.toSummaryResponse(row, filters).status).toBe('pending');
    const ready = reportService.handleSummaryReply(db, { message_id: row.id, result: '正文' }, 1, 1);
    const readyDto = reportService.toSummaryResponse(ready.ok ? ready.row : null, filters);
    expect(readyDto.status).toBe('ready');
    expect(readyDto.summary).toBe('正文');
    expect(readyDto.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const key2 = reportService.scopeKeyOf({ ...filters, from: '2026-11-01' });
    const second = reportService.beginSummaryTurn(db, { userId: 1, scopeKey: key2, filters: { ...filters, from: '2026-11-01' }, agent: AGENT, prompt: 'p', workdir: '/w' });
    const failed = reportService.handleSummaryFail(db, { message_id: second.row.id, reason: 'busy' }, 1, 1);
    const failedDto = reportService.toSummaryResponse(failed.ok ? failed.row : null, { ...filters, from: '2026-11-01' });
    expect(failedDto.status).toBe('failed');
    expect(failedDto.error).toBe('busy');
    expect(failedDto.summary).toBeNull();
  });

  it('listOnlineSummaryAgentIds：属主在线过滤 + 项目约束', () => {
    insertAgent(3, 2, 2, 'agent-other'); // 他人 agent（不属 user 1）
    db.prepare("UPDATE agents SET status = 'offline' WHERE id = 2").run();
    expect(reportService.listOnlineSummaryAgentIds(db, 1, null)).toEqual([1]);
    db.prepare("UPDATE agents SET status = 'online' WHERE id = 2").run();
    expect(reportService.listOnlineSummaryAgentIds(db, 1, null)).toEqual([1, 2]);
    expect(reportService.listOnlineSummaryAgentIds(db, 1, 2)).toEqual([2]);
    expect(reportService.listOnlineSummaryAgentIds(db, 2, null)).toEqual([3]);
  });
});