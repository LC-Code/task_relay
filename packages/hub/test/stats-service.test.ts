/**
 * 统计聚合服务单测（T-110 一期）：buildStatsOverview 全维度口径——
 * 周期/中位/待确认占比、直方图分桶、优先级时长、失败归类、每日行与 token 聚合、
 * 时间构成（精确/近似双路径）、待确认积压、范围/属主/项目过滤、空库形态、DTO 契约。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { StatsOverviewResponseSchema } from '@taskrelay/shared';
import { openDatabase, type HubDb } from '../src/db/index.js';
import { buildStatsOverview, parseDbTs } from '../src/services/stats-service.js';

let hub: HubDb;
let db: Database.Database;
let dir: string;

const NOW = new Date('2026-12-26T12:00:00.000Z');

interface TaskSeed {
  id: number;
  status: string;
  created_at: string;
  user_id?: number;
  project_id?: number;
  priority?: string;
  title?: string;
  started_at?: string | null;
  finished_at?: string | null;
  archived_at?: string | null;
  waiting_since?: string | null;
  state_log_json?: string | null;
  model_usage_json?: string | null;
  cost_usd?: number | null;
  error?: string | null;
}

function insertTask(s: TaskSeed): void {
  db.prepare(
    `INSERT INTO tasks (id, public_id, user_id, project_id, title, priority, status, created_at,
       started_at, finished_at, archived_at, waiting_since, state_log_json, model_usage_json, cost_usd, error, auto_commit_push)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    s.id,
    `T-${s.id}`,
    s.user_id ?? 1,
    s.project_id ?? 1,
    s.title ?? `task-${s.id}`,
    s.priority ?? 'medium',
    s.status,
    s.created_at,
    s.started_at ?? null,
    s.finished_at ?? null,
    s.archived_at ?? null,
    s.waiting_since ?? null,
    s.state_log_json ?? null,
    s.model_usage_json ?? null,
    s.cost_usd ?? null,
    s.error ?? null,
  );
}

function overview(over: Partial<Parameters<typeof buildStatsOverview>[1]> = {}) {
  return buildStatsOverview(db, { range: 'all', scope: 'mine', userId: 1, projectId: null, now: NOW, ...over });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tr-stats-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
  db.prepare("INSERT INTO users (id, email, password_hash, name, role, status) VALUES (1, 'a@b.co', 'x', 'A', 'user', 'active')").run();
  db.prepare("INSERT INTO users (id, email, password_hash, name, role, status) VALUES (2, 'b@b.co', 'x', 'B', 'user', 'active')").run();
  db.prepare("INSERT INTO projects (id, user_id, name, repo_path, base_branch) VALUES (1, 1, 'proj-one', '/w1', 'm')").run();
  db.prepare("INSERT INTO projects (id, user_id, name, repo_path, base_branch) VALUES (2, 2, 'proj-two', '/w2', 'm')").run();
});

afterAll(() => {
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

// 用例间任务/聊天表清零（计数/直方图/每日行断言均为全量口径，需隔离）
beforeEach(() => {
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM chat_messages').run();
  db.prepare('DELETE FROM chat_sessions').run();
});

describe('parseDbTs 双格式解析', () => {
  it('ISO 与 SQLite datetime 同刻等值；缺失/非法 → NaN', () => {
    expect(parseDbTs('2026-12-26T12:00:00.000Z')).toBe(parseDbTs('2026-12-26 12:00:00'));
    expect(parseDbTs('2026-12-26 12:00:00')).toBe(Date.UTC(2026, 11, 26, 12, 0, 0));
    expect(Number.isNaN(parseDbTs(null))).toBe(true);
    expect(Number.isNaN(parseDbTs('not-a-date'))).toBe(true);
  });
});

describe('空库形态', () => {
  it('无任务 → 全零/ null、range_start=今日、状态分布八态齐、DTO 契约通过', () => {
    const r = overview();
    expect(StatsOverviewResponseSchema.parse(r)).toEqual(r);
    expect(r.summary.avg_cycle_s).toBeNull();
    expect(r.summary.total_tokens).toBe(0);
    expect(r.summary.waiting_count).toBe(0);
    expect(r.daily).toEqual([]);
    expect(r.status_distribution).toHaveLength(8);
    expect(r.status_distribution.every((s) => s.count === 0)).toBe(true);
    expect(r.range_start).toBe('2026-12-26');
    expect(r.range_end).toBe('2026-12-26');
    expect(r.time_composition.segments.every((s) => s.seconds === 0 && s.share === null)).toBe(true);
  });
});

describe('周期与待确认占比', () => {
  it('精确路径（state_log）+ 近似路径（存量）混合聚合', () => {
    // 任务 101：done，周期 600s；state_log 完整四段（排队10s/执行290s/待确认300s）
    insertTask({
      id: 101,
      status: 'done',
      created_at: '2026-12-20T00:00:00.000Z',
      started_at: '2026-12-20T00:00:10.000Z',
      finished_at: '2026-12-20T00:10:00.000Z',
      state_log_json: JSON.stringify([
        { from: 'pending', to: 'assigned', at: '2026-12-20T00:00:05.000Z' },
        { from: 'assigned', to: 'running', at: '2026-12-20T00:00:10.000Z' },
        { from: 'running', to: 'waiting_confirm', at: '2026-12-20T00:05:00.000Z' },
        { from: 'waiting_confirm', to: 'done', at: '2026-12-20T00:10:00.000Z' },
      ]),
    });
    // 任务 102：done 存量（无 state_log）→ 近似：排队 0 + 执行 1200s
    insertTask({
      id: 102,
      status: 'done',
      created_at: '2026-12-21T00:00:00.000Z',
      started_at: '2026-12-21T00:00:00.000Z',
      finished_at: '2026-12-21T00:20:00.000Z',
    });
    const r = overview();
    expect(r.summary.avg_cycle_s).toBe(900);
    expect(r.summary.median_cycle_s).toBe(900);
    // 构成总时长 600+1200=1800，待确认 300 → 占比 1/6
    expect(r.summary.waiting_share).toBeCloseTo(0.1667, 3);
    expect(r.time_composition.exact_tasks).toBe(1);
    expect(r.time_composition.approximate_tasks).toBe(1);
    const seg = Object.fromEntries(r.time_composition.segments.map((s) => [s.key, s.seconds]));
    expect(seg.queued).toBe(10);
    expect(seg.executing).toBeCloseTo(290 + 1200, 1);
    expect(seg.waiting_confirm).toBe(300);
    expect(StatsOverviewResponseSchema.parse(r)).toEqual(r);
  });

  it('中位数取偶数样本均值；running 开放段计入执行直至 now', () => {
    insertTask({ id: 111, status: 'done', created_at: '2026-12-22T00:00:00.000Z', started_at: '2026-12-22T00:00:00.000Z', finished_at: '2026-12-22T00:10:00.000Z' });
    insertTask({ id: 112, status: 'done', created_at: '2026-12-22T01:00:00.000Z', started_at: '2026-12-22T01:00:00.000Z', finished_at: '2026-12-22T01:30:00.000Z' });
    // running（有 log）：合成首段排队 + 开放段执行 → now
    insertTask({
      id: 113,
      status: 'running',
      created_at: '2026-12-26T11:00:00.000Z',
      started_at: '2026-12-26T11:00:00.000Z',
      state_log_json: JSON.stringify([{ from: 'assigned', to: 'running', at: '2026-12-26T11:30:00.000Z' }]),
    });
    const r = overview();
    expect(r.summary.median_cycle_s).toBe(1200); // (600+1800)/2
    const seg = Object.fromEntries(r.time_composition.segments.map((s) => [s.key, s.seconds]));
    // 113：首段 [11:00→11:30]@assigned=queued 1800s；开放段 [11:30→12:00]@running=executing 1800s
    expect(seg.queued).toBeGreaterThanOrEqual(1800);
    expect(seg.executing).toBeGreaterThanOrEqual(1800);
  });

  it('从未开始即取消（pending→cancelled）：近似全程排队段', () => {
    insertTask({ id: 121, status: 'cancelled', created_at: '2026-12-23T00:00:00.000Z', finished_at: '2026-12-23T01:00:00.000Z' });
    const r = overview();
    expect(r.summary.avg_cycle_s).toBeNull(); // 非 done 不入周期样本
    const seg = Object.fromEntries(r.time_composition.segments.map((s) => [s.key, s.seconds]));
    expect(seg.queued).toBe(3600);
  });
});

describe('直方图与优先级时长', () => {
  it('冻结五桶分派 + 尾部占比；优先级均值/无样本 null', () => {
    const cycles: Array<[number, string, number]> = [
      // [id, priority, 周期秒]（300/900/3600/20000/100000 恰落五桶各一）
      [131, 'urgent', 300],
      [132, 'medium', 900],
      [133, 'medium', 3600],
      [134, 'high', 20000],
      [135, 'low', 100000],
    ];
    for (const [id, priority, cycleS] of cycles) {
      const created = Date.UTC(2026, 11, 24, 0, 0, 0);
      insertTask({
        id,
        status: 'done',
        priority,
        created_at: new Date(created).toISOString(),
        started_at: new Date(created).toISOString(),
        finished_at: new Date(created + cycleS * 1000).toISOString(),
      });
    }
    const r = overview();
    expect(r.duration_histogram.buckets.map((b) => b.count)).toEqual([1, 1, 1, 1, 1]);
    expect(r.duration_histogram.buckets.map((b) => b.label)).toEqual(['<10m', '10-60m', '1-4h', '4-12h', '>12h']);
    expect(r.duration_histogram.tail_share).toBe(0.2);
    const pa = Object.fromEntries(r.priority_avg.map((p) => [p.priority, p]));
    expect(pa.urgent?.avg_s).toBe(300);
    expect(pa.medium?.avg_s).toBe(2250); // (900+3600)/2
    expect(pa.medium?.count).toBe(2);
    expect(pa.high?.avg_s).toBe(20000);
    expect(pa.low?.avg_s).toBe(100000);
  });
});

describe('失败原因分布', () => {
  it('idle_timeout/timeout 前缀归类，其余 fail 归 executor_error，cancelled 对照桶', () => {
    insertTask({ id: 141, status: 'failed', created_at: '2026-12-24T00:00:00.000Z', error: 'idle_timeout: 静默超时' });
    insertTask({ id: 142, status: 'failed', created_at: '2026-12-24T01:00:00.000Z', error: 'timeout: 墙钟' });
    insertTask({ id: 143, status: 'failed', created_at: '2026-12-24T02:00:00.000Z', error: 'executor_error: 崩溃' });
    insertTask({ id: 144, status: 'failed', created_at: '2026-12-24T03:00:00.000Z', error: 'workdir_dirty: 脏工作区' });
    insertTask({ id: 145, status: 'failed', created_at: '2026-12-24T04:00:00.000Z', error: null });
    insertTask({ id: 146, status: 'cancelled', created_at: '2026-12-24T05:00:00.000Z' });
    const r = overview();
    expect(Object.fromEntries(r.failure_reasons.map((f) => [f.reason, f.count]))).toEqual({
      idle_timeout: 1,
      timeout: 1,
      executor_error: 3,
      cancelled: 1,
    });
    expect(r.summary.failed_count).toBe(5);
    expect(r.summary.cancelled_count).toBe(1);
  });
});

describe('每日行与 token 聚合', () => {
  it('创建日队列：任务数/终态/token；峰值日；per-model 与 per-project；cost 参考', () => {
    const usage = JSON.stringify({
      'claude-x': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 10, cacheCreationInputTokens: 5 },
    });
    insertTask({ id: 151, status: 'done', created_at: '2026-12-24T00:00:00.000Z', model_usage_json: usage, cost_usd: 0.05 });
    insertTask({ id: 152, status: 'done', created_at: '2026-12-24T06:00:00.000Z', model_usage_json: usage, cost_usd: 0.03 });
    insertTask({ id: 153, status: 'failed', created_at: '2026-12-24T08:00:00.000Z', error: 'timeout: x' });
    insertTask({ id: 154, status: 'done', created_at: '2026-12-25T00:00:00.000Z', project_id: 2, user_id: 2, model_usage_json: usage, cost_usd: 0.02 });
    const r = overview({ scope: 'global' });
    expect(r.daily).toEqual([
      { date: '2026-12-24', tasks: 3, done: 2, failed: 1, cancelled: 0, tokens: 330 },
      { date: '2026-12-25', tasks: 1, done: 1, failed: 0, cancelled: 0, tokens: 165 },
    ]);
    expect(r.summary.total_tokens).toBe(495);
    expect(r.summary.peak_day).toEqual({ date: '2026-12-24', tokens: 330 });
    expect(r.tokens.by_model).toEqual([
      { model: 'claude-x', input: 300, output: 150, cache_read: 30, cache_creation: 15, chat: 0, total: 495 },
    ]);
    expect(r.tokens.total.total).toBe(495);
    expect(r.tokens.by_project).toEqual([
      { project_id: 1, name: 'proj-one', total: 330 },
      { project_id: 2, name: 'proj-two', total: 165 },
    ]);
    expect(r.tokens.cost_usd_ref).toBe(0.1);
  });

  it('损坏 model_usage_json 静默跳过；SQLite datetime 格式日期键正确归日', () => {
    insertTask({ id: 161, status: 'done', created_at: '2026-12-24 08:30:00', model_usage_json: '{broken' });
    insertTask({ id: 162, status: 'done', created_at: '2026-12-24 23:59:00', model_usage_json: '[]' });
    const r = overview();
    expect(r.daily).toEqual([{ date: '2026-12-24', tasks: 2, done: 2, failed: 0, cancelled: 0, tokens: 0 }]);
    expect(r.summary.total_tokens).toBe(0);
    expect(r.tokens.cost_usd_ref).toBeNull();
  });
});

/* ---------- T-125 对话侧 token 聚合（任务+对话合并口径） ---------- */

describe('对话侧 token 聚合（T-125）', () => {
  const usageX = JSON.stringify({ 'claude-x': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 10, cacheCreationInputTokens: 5 } });
  const usageY = JSON.stringify({ 'claude-y': { inputTokens: 200 } });

  function mkChatSession(id: number, userId: number, projectId: number): void {
    db.prepare('INSERT INTO chat_sessions (id, user_id, project_id) VALUES (?, ?, ?)').run(id, userId, projectId);
  }
  function mkChatMsg(sessionId: number, usageJson: string | null, createdAt: string): void {
    db.prepare(
      "INSERT INTO chat_messages (chat_session_id, role, kind, content, status, model_usage_json, created_at) VALUES (?, 'agent', 'message', 'x', 'replied', ?, ?)",
    ).run(sessionId, usageJson, createdAt);
  }

  it('项目级合并：任务侧+对话侧进同一项目合计/累计摘要/per-model chat 列；纯对话日出 daily 行（tasks=0）', () => {
    insertTask({ id: 181, status: 'done', created_at: '2026-12-24T00:00:00.000Z', model_usage_json: usageX });
    mkChatSession(1, 1, 1);
    mkChatMsg(1, usageX, '2026-12-24T06:00:00.000Z'); // 与任务同日：claude-x 对话侧 165
    mkChatMsg(1, usageY, '2026-12-26T08:00:00.000Z'); // 纯对话日：claude-y 200（无任务）
    const r = overview();
    // 累计摘要 = 任务 165 + 对话 165+200 = 530（合并口径）
    expect(r.summary.total_tokens).toBe(530);
    // 热力图日行：对话 token 归消息落库日；纯对话日 tasks=0 而 tokens>0
    expect(r.daily).toEqual([
      { date: '2026-12-24', tasks: 1, done: 1, failed: 0, cancelled: 0, tokens: 330 },
      { date: '2026-12-26', tasks: 0, done: 0, failed: 0, cancelled: 0, tokens: 200 },
    ]);
    expect(r.summary.peak_day).toEqual({ date: '2026-12-24', tokens: 330 });
    // per-model：四列=任务侧；chat=对话侧合计；total=两侧之和（降序）
    expect(r.tokens.by_model).toEqual([
      { model: 'claude-x', input: 100, output: 50, cache_read: 10, cache_creation: 5, chat: 165, total: 330 },
      { model: 'claude-y', input: 0, output: 0, cache_read: 0, cache_creation: 0, chat: 200, total: 200 },
    ]);
    expect(r.tokens.total).toEqual({ input: 100, output: 50, cache_read: 10, cache_creation: 5, chat: 365, total: 530 });
    // 按项目合计 = 任务+对话（proj-one 530）
    expect(r.tokens.by_project).toEqual([{ project_id: 1, name: 'proj-one', total: 530 }]);
    expect(StatsOverviewResponseSchema.parse(r)).toEqual(r);
  });

  it('scope=mine 按会话属主过滤；projectId 下钻按会话项目过滤', () => {
    mkChatSession(2, 2, 2);
    mkChatMsg(2, usageX, '2026-12-24T00:00:00.000Z');
    expect(overview().summary.total_tokens).toBe(0); // mine(userId=1)：他人会话不计
    expect(overview({ scope: 'global' }).summary.total_tokens).toBe(165);
    expect(overview({ scope: 'global', projectId: 1 }).summary.total_tokens).toBe(0); // 下钻 proj-one：会话属 proj-two 不计
    expect(overview({ scope: 'global', projectId: 2 }).summary.total_tokens).toBe(165);
  });

  it('时间窗过滤：窗口外对话消息不入聚合（7d 排除、all 纳入）', () => {
    mkChatSession(3, 1, 1);
    mkChatMsg(3, usageX, '2026-12-01T00:00:00.000Z'); // NOW-25d，7d 窗外
    expect(overview({ range: '7d' }).summary.total_tokens).toBe(0);
    expect(overview({ range: '7d' }).tokens.by_model).toEqual([]);
    expect(overview({ range: 'all' }).summary.total_tokens).toBe(165);
  });

  it('历史回合 NULL/损坏 JSON 留空不造数（不产生 daily 行、不入 per-model）', () => {
    mkChatSession(4, 1, 1);
    mkChatMsg(4, null, '2026-12-24T00:00:00.000Z');
    mkChatMsg(4, '{broken', '2026-12-25T00:00:00.000Z');
    const r = overview();
    expect(r.summary.total_tokens).toBe(0);
    expect(r.daily).toEqual([]);
    expect(r.tokens.by_model).toEqual([]);
    expect(r.tokens.by_project).toEqual([]);
  });

  it('range=all 网格起点兼顾最早对话消息日（对话早于最早任务时不丢色阶数据）', () => {
    insertTask({ id: 182, status: 'done', created_at: '2026-12-20T00:00:00.000Z' });
    mkChatSession(5, 1, 1);
    mkChatMsg(5, usageX, '2026-12-10T00:00:00.000Z');
    expect(overview({ range: 'all' }).range_start).toBe('2026-12-10');
    // 无对话行时语义不变（最早任务创建日）
    db.prepare('DELETE FROM chat_messages').run();
    db.prepare('DELETE FROM chat_sessions').run();
    expect(overview({ range: 'all' }).range_start).toBe('2026-12-20');
  });
});

describe('时间范围过滤（created_at 队列）', () => {
  it('7d/30d/all 三档窗口切分正确', () => {
    insertTask({ id: 171, status: 'done', created_at: '2026-12-25T00:00:00.000Z', started_at: '2026-12-25T00:00:00.000Z', finished_at: '2026-12-25T00:10:00.000Z' });
    insertTask({ id: 172, status: 'done', created_at: '2026-12-10T00:00:00.000Z', started_at: '2026-12-10T00:00:00.000Z', finished_at: '2026-12-10T00:20:00.000Z' });
    insertTask({ id: 173, status: 'done', created_at: '2026-10-01T00:00:00.000Z', started_at: '2026-10-01T00:00:00.000Z', finished_at: '2026-10-01T00:30:00.000Z' });
    const r7 = overview({ range: '7d' });
    expect(r7.daily.map((d) => d.date)).toEqual(['2026-12-25']);
    expect(r7.summary.completed_count).toBe(1);
    expect(r7.range_start).toBe('2026-12-19'); // now-7d
    const r30 = overview({ range: '30d' });
    expect(r30.summary.completed_count).toBe(2);
    expect(r30.range_start).toBe('2026-11-26');
    const rAll = overview({ range: 'all' });
    expect(rAll.summary.completed_count).toBe(3);
    expect(rAll.range_start).toBe('2026-10-01'); // 最早任务创建日
  });
});

describe('两级权限与项目下钻（服务层口径）', () => {
  it('mine 仅属主任务；global 全体；project_id 过滤叠加', () => {
    insertTask({ id: 181, status: 'done', user_id: 1, project_id: 1, created_at: '2026-12-24T00:00:00.000Z', started_at: '2026-12-24T00:00:00.000Z', finished_at: '2026-12-24T00:10:00.000Z' });
    insertTask({ id: 182, status: 'done', user_id: 2, project_id: 2, created_at: '2026-12-24T00:00:00.000Z', started_at: '2026-12-24T00:00:00.000Z', finished_at: '2026-12-24T00:20:00.000Z' });
    const mine = overview({ scope: 'mine', userId: 1 });
    expect(mine.summary.completed_count).toBe(1);
    expect(mine.status_distribution.find((s) => s.status === 'done')?.count).toBe(1);
    const global = overview({ scope: 'global' });
    expect(global.summary.completed_count).toBe(2);
    expect(global.status_distribution.find((s) => s.status === 'done')?.count).toBe(2);
    const drilled = overview({ scope: 'global', projectId: 2 });
    expect(drilled.summary.completed_count).toBe(1);
    expect(drilled.project_id).toBe(2);
  });

  it('archived 任务计入队列聚合但不计入当前态分布/积压', () => {
    insertTask({ id: 191, status: 'done', created_at: '2026-12-24T00:00:00.000Z', started_at: '2026-12-24T00:00:00.000Z', finished_at: '2026-12-24T00:10:00.000Z', archived_at: '2026-12-25T00:00:00.000Z' });
    insertTask({ id: 192, status: 'waiting_confirm', created_at: '2026-12-26T00:00:00.000Z', waiting_since: '2026-12-26T00:00:00.000Z', archived_at: '2026-12-26T06:00:00.000Z' });
    const r = overview();
    expect(r.summary.completed_count).toBe(1); // 归档 done 仍计入历史队列
    expect(r.status_distribution.find((s) => s.status === 'done')?.count).toBe(0); // 当前态排除归档
    expect(r.summary.waiting_count).toBe(0);
  });
});

describe('待确认积压（当前态存量口径）', () => {
  it('数量/最久/均值/top5 升序；waiting_since 缺失行排末尾且 waiting_s=null', () => {
    for (let i = 0; i < 6; i++) {
      insertTask({
        id: 200 + i,
        status: 'waiting_confirm',
        created_at: '2026-12-26T00:00:00.000Z',
        waiting_since: new Date(Date.UTC(2026, 11, 26, i, 0)).toISOString(), // 第 i 小时起积压
        title: `waiting-${i}`,
      });
    }
    insertTask({ id: 210, status: 'waiting_confirm', created_at: '2026-12-26T00:00:00.000Z', waiting_since: null, title: 'legacy' });
    const r = overview();
    expect(r.summary.waiting_count).toBe(7);
    expect(r.waiting_now).toHaveLength(5);
    expect(r.waiting_now.map((w) => w.public_id)).toEqual(['T-200', 'T-201', 'T-202', 'T-203', 'T-204']);
    // T-200 自 00:00 起 → 至 now(12:00) 12h 最久；legacy（waiting_since null）不入时长均值
    expect(r.summary.waiting_longest_s).toBe(12 * 3600);
    expect(r.summary.waiting_oldest).toEqual({ public_id: 'T-200', title: 'waiting-0' });
    // 均值 = (12+11+10+9+8+7)/6 小时 → 秒
    expect(r.summary.waiting_avg_s).toBeCloseTo((57 * 3600) / 6, 1);
  });

  it('waiting_since 缺失行 waiting_s=null 且排非缺失行之后', () => {
    insertTask({ id: 220, status: 'waiting_confirm', created_at: '2026-12-26T00:00:00.000Z', waiting_since: null, title: 'null-first' });
    insertTask({ id: 221, status: 'waiting_confirm', created_at: '2026-12-26T00:00:00.000Z', waiting_since: '2026-12-26T11:00:00.000Z', title: 'set' });
    const r = overview({ projectId: null });
    const order = r.waiting_now.map((w) => w.public_id);
    expect(order.indexOf('T-221')).toBeLessThan(order.indexOf('T-220'));
    expect(r.waiting_now.find((w) => w.public_id === 'T-220')?.waiting_s).toBeNull();
    expect(r.waiting_now.find((w) => w.public_id === 'T-221')?.waiting_s).toBe(3600);
  });
});

describe('状态分布（当前态）', () => {
  it('八态齐备零填充；多状态计数正确', () => {
    insertTask({ id: 231, status: 'pending', created_at: '2026-12-26T00:00:00.000Z' });
    insertTask({ id: 232, status: 'running', created_at: '2026-12-26T00:00:00.000Z' });
    insertTask({ id: 233, status: 'interrupted', created_at: '2026-12-26T00:00:00.000Z' });
    const r = overview();
    const dist = Object.fromEntries(r.status_distribution.map((s) => [s.status, s.count]));
    expect(dist.pending).toBe(1);
    expect(dist.running).toBe(1);
    expect(dist.interrupted).toBe(1);
    expect(dist.done).toBe(0);
    expect(r.status_distribution.map((s) => s.status)).toEqual([
      'pending',
      'assigned',
      'running',
      'waiting_confirm',
      'done',
      'failed',
      'cancelled',
      'interrupted',
    ]);
  });
});