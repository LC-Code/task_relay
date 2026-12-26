import type Database from 'better-sqlite3';
import {
  DURATION_BUCKETS,
  FAILURE_CATEGORIES,
  PRIORITIES,
  TASK_STATUSES,
  TIME_COMPOSITION_KEYS,
  isTerminal,
  type FailureCategory,
  type StatsOverview,
  type StatsRange,
  type StatsScope,
  type TaskStatus,
  type TimeCompositionKey,
} from '@taskrelay/shared';

/**
 * 统计看板聚合（T-110 一期）：GET /api/stats/overview 数据源（路由层 stats-routes.ts 做
 * 鉴权/范围强制/项目归属校验后调用本服务）。口径冻结点（契约见 shared/stats.ts）：
 * - 时间窗 = 任务 created_at 队列（7d/30d/all）；「当前态」块（状态分布/待确认积压与最久列表）
 *   为存量口径，不受时间窗过滤；
 * - 周期/直方图/优先级时长样本 = done 且有 started/finished 的任务（真正跑完执行的）；
 *   平均周期 = created_at→finished_at（含待确认停留段——用户体感的交付时间）；
 * - 时间构成 = state_log 流转记录逐段聚合；无流转记录的存量任务用 created/started/finished
 *   近似（approximate_tasks 计数标注）；
 * - token 主口径（T-125 二期合并）= 任务侧 modelUsage 四列聚合（入/出/缓存读/缓存写）
 *   + 对话侧 chat_messages.model_usage_json 聚合（JOIN chat_sessions 取 project_id/属主，
 *   按消息落库日归日——可出现 tasks=0 而 tokens>0 的纯对话日）；cost_usd 仅参考（任务侧独有）。
 * 数据量为自托管工具量级（千级任务行），聚合在 JS 侧完成（model_usage/state_log 需 JSON
 * 解析，SQL 聚合反而碎片化）；DB 时间戳双格式（ISO 与 SQLite datetime）在解析层归一。
 */

/** 统计聚合入参（范围/权限已在路由层裁定——本服务只做数据聚合） */
export interface StatsQueryInput {
  range: StatsRange;
  /** 生效范围：mine=仅 userId 的任务；global=全体（仅管理员可达，路由层强制） */
  scope: StatsScope;
  /** scope=mine 时的属主；global 时忽略 */
  userId: number;
  /** 项目下钻（null=不过滤）；归属校验在路由层 */
  projectId: number | null;
  /** 时钟注入（测试用）；缺省当前时间 */
  now?: Date;
}

/** 聚合读取的任务行（显式列集——避免拖回 diff_snapshot 等大列） */
interface StatsTaskRow {
  id: number;
  public_id: string;
  title: string;
  priority: string;
  status: string;
  project_id: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  archived_at: string | null;
  waiting_since: string | null;
  state_log_json: string | null;
  model_usage_json: string | null;
  cost_usd: number | null;
  error: string | null;
}

/** 待确认积压行（当前态查询） */
interface WaitingRow {
  public_id: string;
  title: string;
  priority: string;
  project_id: number;
  waiting_since: string | null;
}

const DAY_MS = 86_400_000;
const RANGE_DAYS: Record<Exclude<StatsRange, 'all'>, number> = { '7d': 7, '30d': 30 };
/** token 按项目聚合展示上限（长尾项目不占屏） */
const PROJECT_TOKENS_TOP = 10;
/** 待确认最久列表条数（与 shared DTO 注释一致） */
const WAITING_NOW_LIMIT = 5;

/** DB 时间戳解析：兼容两种落库格式——ISO（toISOString，带 T/Z）与 SQLite datetime('now')
 *  （空格分隔、无时区标记，按 UTC 解析；与 web format.parseDbTimestamp 同口径）。缺失/非法 → NaN */
export function parseDbTs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const trimmed = value.trim();
  if (trimmed === '') return Number.NaN;
  if (/(?:Z|[+-]\d{2}(?::?\d{2}))$/i.test(trimmed)) {
    const t = Date.parse(trimmed);
    return Number.isNaN(t) ? Number.NaN : t;
  }
  const t = Date.parse(trimmed.includes('T') ? `${trimmed}Z` : `${trimmed.replace(' ', 'T')}Z`);
  return Number.isNaN(t) ? Number.NaN : t;
}

/** UTC 日期键 'YYYY-MM-DD'（缺失/非法 → null） */
function dayKeyOf(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = /^\d{4}-\d{2}-\d{2}/.exec(value.trim());
  return m ? m[0] : null;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** 有限非负数归一（SDK usage 字段防御：缺失/NaN/负数 → 0；取整——token 计数语义） */
function tokenNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/** 时长秒归一（≥0、保留 1 位小数——聚合输出防浮点噪声） */
function secs(ms: number): number {
  return Math.max(0, Math.round((ms / 1000) * 10) / 10);
}

/** 状态 → 时间构成阶段（冻结映射：running=执行；waiting_confirm=待确认；pending/assigned=排队待认领；
 *  其余（interrupted 及终态残留段）=其他） */
function phaseOf(status: string): TimeCompositionKey {
  if (status === 'running') return 'executing';
  if (status === 'waiting_confirm') return 'waiting_confirm';
  if (status === 'pending' || status === 'assigned') return 'queued';
  return 'other';
}

interface ModelAcc {
  input: number;
  output: number;
  cache_read: number;
  cache_creation: number;
}

function emptyAcc(): ModelAcc {
  return { input: 0, output: 0, cache_read: 0, cache_creation: 0 };
}

function accAdd(a: ModelAcc, b: ModelAcc): void {
  a.input += b.input;
  a.output += b.output;
  a.cache_read += b.cache_read;
  a.cache_creation += b.cache_creation;
}

function accTotal(a: ModelAcc): number {
  return a.input + a.output + a.cache_read + a.cache_creation;
}

/** 任务 model_usage_json（SDK ModelUsage：Record<模型, {inputTokens,...}>）累加到 per-model 表；
 *  损坏 JSON/非法形状静默跳过（统计补充数据不反噬） */
function accumulateModelUsage(json: string | null, byModel: Map<string, ModelAcc>): void {
  if (!json) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  for (const [model, usage] of Object.entries(parsed as Record<string, unknown>)) {
    if (!usage || typeof usage !== 'object') continue;
    const u = usage as Record<string, unknown>;
    const acc: ModelAcc = {
      input: tokenNum(u.inputTokens),
      output: tokenNum(u.outputTokens),
      cache_read: tokenNum(u.cacheReadInputTokens),
      cache_creation: tokenNum(u.cacheCreationInputTokens),
    };
    if (accTotal(acc) === 0) continue;
    const cur = byModel.get(model) ?? emptyAcc();
    accAdd(cur, acc);
    byModel.set(model, cur);
  }
}

/** 单任务 modelUsage 四列合计（每日 token/累计 token 口径） */
function taskTokens(json: string | null): number {
  const byModel = new Map<string, ModelAcc>();
  accumulateModelUsage(json, byModel);
  let sum = 0;
  for (const acc of byModel.values()) sum += accTotal(acc);
  return sum;
}

interface StateLogEntry {
  from: string;
  to: string;
  at: number;
}

/** 流转记录解析：仅保留 at 可解析的条目（脏条目跳过——段聚合以剩余条目为准） */
function parseStateLog(json: string | null): StateLogEntry[] {
  if (!json) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: StateLogEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (typeof e.from !== 'string' || typeof e.to !== 'string') continue;
    const at = parseDbTs(typeof e.at === 'string' ? e.at : null);
    if (Number.isNaN(at)) continue;
    out.push({ from: e.from, to: e.to, at });
  }
  return out;
}

interface CompositionResult {
  seconds: Record<TimeCompositionKey, number>;
  /** true=state_log 精确聚合；false=created/started/finished 近似（存量任务） */
  exact: boolean;
}

function emptyComposition(): Record<TimeCompositionKey, number> {
  const acc = { executing: 0, waiting_confirm: 0, queued: 0, other: 0 } as Record<TimeCompositionKey, number>;
  return acc;
}

/**
 * 单任务时间构成。
 * 精确路径（有流转记录）：段 = [created→e0.at]@phase(e0.from)（合成首段——覆盖绕过
 * updateTaskStatus 的早段历史，如 assignTask 直写 assigned）+ [e(i).at→e(i+1).at]@phase(e(i).to)
 * + 非终态开放段 [e(n-1).at→now]@phase(e(n-1).to)。
 * 近似路径（存量任务无记录）：queued=created→started（或 →now/finished）、executing=started→
 * finished（或 →now）；待确认停留历史不可考按 0（口径注记由 approximate_tasks 计数承担）。
 */
function taskComposition(row: StatsTaskRow, nowMs: number): CompositionResult {
  const log = parseStateLog(row.state_log_json);
  const created = parseDbTs(row.created_at);
  const result: CompositionResult = { seconds: emptyComposition(), exact: log.length > 0 && !Number.isNaN(created) };
  if (result.exact) {
    const add = (fromMs: number, toMs: number, status: string): void => {
      result.seconds[phaseOf(status)] += secs(toMs - fromMs);
    };
    add(created, log[0]!.at, log[0]!.from);
    for (let i = 0; i + 1 < log.length; i++) add(log[i]!.at, log[i + 1]!.at, log[i]!.to);
    const last = log[log.length - 1]!;
    if (!isTerminal(row.status as TaskStatus)) add(last.at, nowMs, last.to);
    return result;
  }
  // 近似路径
  const started = parseDbTs(row.started_at);
  const finished = parseDbTs(row.finished_at);
  const end = isTerminal(row.status as TaskStatus) ? finished : nowMs;
  if (!Number.isNaN(created)) {
    if (!Number.isNaN(started)) {
      result.seconds.queued += secs(started - created);
      if (!Number.isNaN(end)) result.seconds.executing += secs(end - started);
    } else if (!Number.isNaN(end)) {
      // 从未开始即终结（如 pending 期取消）：全程排队段
      result.seconds.queued += secs(end - created);
    }
  }
  return result;
}

/** 失败原因归类（冻结四类）：idle_timeout（活性熔断）/ timeout（墙钟）优先前缀判定，
 *  其余 fail 原因（workdir 类/budget/resume/split/executor/internal）归并 executor_error */
function classifyFailure(error: string | null): FailureCategory {
  const text = (error ?? '').trim();
  if (text.startsWith('idle_timeout')) return 'idle_timeout';
  if (text.startsWith('timeout')) return 'timeout';
  return 'executor_error';
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  const v = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(v * 10) / 10;
}

/** 聚合主入口：返回完整 StatsOverview（DTO 契约见 shared/stats.ts） */
export function buildStatsOverview(db: Database.Database, input: StatsQueryInput): StatsOverview {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const cutoffMs = input.range === 'all' ? null : nowMs - RANGE_DAYS[input.range] * DAY_MS;

  // ---- 队列行（scope+项目过滤在 SQL；时间窗在 JS——DB 时间戳双格式兼容） ----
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
  const scopeSql = `WHERE ${where.join(' AND ')}`;
  const rows = db
    .prepare(
      `SELECT id, public_id, title, priority, status, project_id, created_at, started_at, finished_at,
              archived_at, waiting_since, state_log_json, model_usage_json, cost_usd, error
       FROM tasks ${scopeSql}`,
    )
    .all(...params) as StatsTaskRow[];
  const cohort =
    cutoffMs === null ? rows : rows.filter((r) => !Number.isNaN(parseDbTs(r.created_at)) && parseDbTs(r.created_at) >= cutoffMs);

  // ---- 当前态块（存量口径，不受时间窗过滤；archived 不计——看板治理态非工作状态） ----
  const statusCounts = new Map<string, number>();
  for (const s of TASK_STATUSES) statusCounts.set(s, 0);
  for (const r of db.prepare(`SELECT status, COUNT(*) AS n FROM tasks ${scopeSql} AND archived_at IS NULL GROUP BY status`).all(...params) as Array<{
    status: string;
    n: number;
  }>) {
    statusCounts.set(r.status, r.n);
  }
  const waitingRows = db
    .prepare(
      `SELECT public_id, title, priority, project_id, waiting_since FROM tasks
       ${scopeSql} AND status = 'waiting_confirm' AND archived_at IS NULL
       ORDER BY (waiting_since IS NULL), waiting_since ASC`,
    )
    .all(...params) as WaitingRow[];
  const waitingNow = waitingRows.slice(0, WAITING_NOW_LIMIT).map((r) => {
    const ws = parseDbTs(r.waiting_since);
    return {
      public_id: r.public_id,
      title: r.title,
      priority: (PRIORITIES as readonly string[]).includes(r.priority) ? (r.priority as (typeof PRIORITIES)[number]) : 'medium',
      project_id: r.project_id,
      waiting_s: Number.isNaN(ws) ? null : secs(nowMs - ws),
    };
  });
  const waitingDurations = waitingRows.map((r) => parseDbTs(r.waiting_since)).filter((t) => !Number.isNaN(t));

  // ---- 队列聚合 ----
  // 完成样本（done 且有 started/finished）：周期 = created→finished（含待确认停留段）
  const completed = cohort.filter(
    (r) => r.status === 'done' && !Number.isNaN(parseDbTs(r.started_at)) && !Number.isNaN(parseDbTs(r.finished_at)),
  );
  const cycles = completed
    .map((r) => (parseDbTs(r.finished_at) - parseDbTs(r.created_at)) / 1000)
    .filter((s) => Number.isFinite(s) && s >= 0)
    .map((s) => Math.round(s * 10) / 10)
    .sort((a, b) => a - b);
  const avgCycle = cycles.length > 0 ? Math.round((cycles.reduce((a, b) => a + b, 0) / cycles.length) * 10) / 10 : null;
  const medCycle = median(cycles);

  // 时间构成（含待确认停留——waiting_share 数据源）
  const compSeconds = emptyComposition();
  let exactTasks = 0;
  let approximateTasks = 0;
  for (const r of cohort) {
    const c = taskComposition(r, nowMs);
    for (const key of TIME_COMPOSITION_KEYS) compSeconds[key] += c.seconds[key];
    if (c.exact) exactTasks++;
    else approximateTasks++;
  }
  const compTotal = TIME_COMPOSITION_KEYS.reduce((a, k) => a + compSeconds[k], 0);
  const waitingShare =
    cycles.length > 0 && compTotal > 0 ? Math.min(1, Math.round((compSeconds.waiting_confirm / compTotal) * 10000) / 10000) : null;

  // 完成时长直方图（冻结分桶）
  const bucketCounts = DURATION_BUCKETS.map(() => 0);
  for (const s of cycles) {
    for (let i = 0; i < DURATION_BUCKETS.length; i++) {
      const b = DURATION_BUCKETS[i]!;
      if (s >= b.min_s && (b.max_s === null || s < b.max_s)) {
        bucketCounts[i]!++;
        break;
      }
    }
  }
  const tailShare = cycles.length > 0 ? Math.round((bucketCounts[bucketCounts.length - 1]! / cycles.length) * 10000) / 10000 : null;

  // 各优先级平均完成时长（无样本 → avg null）
  const priorityAvg = PRIORITIES.map((p) => {
    const samples = completed.filter((r) => r.priority === p);
    const vals = samples
      .map((r) => (parseDbTs(r.finished_at) - parseDbTs(r.created_at)) / 1000)
      .filter((s) => Number.isFinite(s) && s >= 0);
    return {
      priority: p,
      avg_s: vals.length > 0 ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null,
      count: samples.length,
    };
  });

  // 失败原因分布（failed 按 error 前缀归类 + cancelled 对照桶；零计数桶也返回）
  const failureCounts = new Map<FailureCategory, number>(FAILURE_CATEGORIES.map((c) => [c, 0]));
  let completedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  for (const r of cohort) {
    if (r.status === 'done') completedCount++;
    else if (r.status === 'failed') {
      failedCount++;
      const cat = classifyFailure(r.error);
      failureCounts.set(cat, (failureCounts.get(cat) ?? 0) + 1);
    } else if (r.status === 'cancelled') {
      cancelledCount++;
      // cancelled 同块对照桶（冻结口径四类之一——非失败，但分布图与失败并列呈现）
      failureCounts.set('cancelled', (failureCounts.get('cancelled') ?? 0) + 1);
    }
  }

  // 每日行（创建日队列：当日创建任务数及其终态/token）+ token 聚合
  interface DailyAcc {
    tasks: number;
    done: number;
    failed: number;
    cancelled: number;
    tokens: number;
  }
  const dailyMap = new Map<string, DailyAcc>();
  const taskByModel = new Map<string, ModelAcc>();
  const byProjectTokens = new Map<number, number>();
  let totalTokens = 0;
  let costRef = 0;
  let hasCost = false;
  for (const r of cohort) {
    // 单次解析三用：每日 token（创建日队列）/ 累计 token / per-model 与 per-project 聚合
    const tk = taskTokens(r.model_usage_json);
    totalTokens += tk;
    const day = dayKeyOf(r.created_at);
    if (day) {
      const acc = dailyMap.get(day) ?? { tasks: 0, done: 0, failed: 0, cancelled: 0, tokens: 0 };
      acc.tasks++;
      if (r.status === 'done') acc.done++;
      else if (r.status === 'failed') acc.failed++;
      else if (r.status === 'cancelled') acc.cancelled++;
      acc.tokens += tk;
      dailyMap.set(day, acc);
    }
    if (tk > 0) {
      accumulateModelUsage(r.model_usage_json, taskByModel);
      byProjectTokens.set(r.project_id, (byProjectTokens.get(r.project_id) ?? 0) + tk);
    }
    if (r.cost_usd !== null && Number.isFinite(r.cost_usd)) {
      costRef += r.cost_usd;
      hasCost = true;
    }
  }

  // ---- 对话侧 token 聚合（T-125 二期）：chat_messages.model_usage_json × chat_sessions ----
  // 口径与任务侧对齐：scope/项目过滤在 SQL（会话属主/项目），时间窗在 JS（created_at 双格式归一）；
  // 按消息落库日归日（纯对话日 tasks=0 而 tokens>0 合法）；tk=0（NULL 已在 SQL 滤除/损坏/全零）
  // 不入 daily 不占项目槽——与任务侧「有活动才出行」一致，历史回合 NULL 留空不造数
  interface ChatUsageRow {
    model_usage_json: string;
    created_at: string;
    project_id: number;
  }
  const chatWhere: string[] = ["m.model_usage_json IS NOT NULL"];
  const chatParams: unknown[] = [];
  if (input.scope === 'mine') {
    chatWhere.push('cs.user_id = ?');
    chatParams.push(input.userId);
  }
  if (input.projectId !== null) {
    chatWhere.push('cs.project_id = ?');
    chatParams.push(input.projectId);
  }
  const chatRows = db
    .prepare(
      `SELECT m.model_usage_json, m.created_at, cs.project_id
       FROM chat_messages m
       JOIN chat_sessions cs ON cs.id = m.chat_session_id
       WHERE ${chatWhere.join(' AND ')}`,
    )
    .all(...chatParams) as ChatUsageRow[];
  const chatByModel = new Map<string, ModelAcc>();
  let chatTokensTotal = 0;
  let earliestChatDay: string | null = null;
  for (const r of chatRows) {
    const ts = parseDbTs(r.created_at);
    if (cutoffMs !== null && (Number.isNaN(ts) || ts < cutoffMs)) continue;
    const tk = taskTokens(r.model_usage_json);
    if (tk <= 0) continue;
    chatTokensTotal += tk;
    const day = dayKeyOf(r.created_at);
    if (day) {
      if (earliestChatDay === null || day < earliestChatDay) earliestChatDay = day;
      const acc = dailyMap.get(day) ?? { tasks: 0, done: 0, failed: 0, cancelled: 0, tokens: 0 };
      acc.tokens += tk;
      dailyMap.set(day, acc);
    }
    accumulateModelUsage(r.model_usage_json, chatByModel);
    byProjectTokens.set(r.project_id, (byProjectTokens.get(r.project_id) ?? 0) + tk);
  }
  totalTokens += chatTokensTotal;
  const daily = [...dailyMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, acc]) => ({ date, ...acc }));
  let peakDay: { date: string; tokens: number } | null = null;
  for (const row of daily) {
    if (row.tokens > 0 && (peakDay === null || row.tokens > peakDay.tokens)) peakDay = { date: row.date, tokens: row.tokens };
  }

  // 任务侧+对话侧 per-model 合并（T-125）：四列分列=任务侧（对话侧不细分四列）；
  // chat=对话侧该模型合计；total=两侧之和（合并口径，与 summary.total_tokens 一致）
  const modelNames = new Set<string>([...taskByModel.keys(), ...chatByModel.keys()]);
  const tokensTotal = emptyAcc();
  const byModelSorted = [...modelNames]
    .map((model) => {
      const taskAcc = taskByModel.get(model) ?? emptyAcc();
      const chatTotal = accTotal(chatByModel.get(model) ?? emptyAcc());
      return {
        model,
        input: taskAcc.input,
        output: taskAcc.output,
        cache_read: taskAcc.cache_read,
        cache_creation: taskAcc.cache_creation,
        chat: chatTotal,
        total: accTotal(taskAcc) + chatTotal,
      };
    })
    .sort((a, b) => b.total - a.total || (a.model < b.model ? -1 : 1));
  for (const entry of byModelSorted) {
    tokensTotal.input += entry.input;
    tokensTotal.output += entry.output;
    tokensTotal.cache_read += entry.cache_read;
    tokensTotal.cache_creation += entry.cache_creation;
  }

  // token 按项目聚合（前 10；项目名批量取——缺失行以 id 占位防脏数据崩页）
  const projectIds = [...byProjectTokens.keys()];
  const projectName = new Map<number, string>();
  if (projectIds.length > 0) {
    const ph = projectIds.map(() => '?').join(',');
    for (const p of db.prepare(`SELECT id, name FROM projects WHERE id IN (${ph})`).all(...projectIds) as Array<{
      id: number;
      name: string;
    }>) {
      projectName.set(p.id, p.name);
    }
  }
  const byProject = [...byProjectTokens.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, PROJECT_TOKENS_TOP)
    .map(([project_id, total]) => ({ project_id, name: projectName.get(project_id) ?? `项目#${project_id}`, total }));

  // ---- 窗口边界（热力图网格起点/终点） ----
  let rangeStart: string;
  if (cutoffMs !== null) rangeStart = utcDay(new Date(cutoffMs));
  else {
    let minDay: string | null = null;
    for (const r of rows) {
      const d = dayKeyOf(r.created_at);
      if (d && (minDay === null || d < minDay)) minDay = d;
    }
    // T-125：网格起点兼顾最早对话消息日——对话 token 可能早于最早任务创建日
    // （先聊天后建任务常态），否则早期对话日落在网格外、token 色阶丢数
    if (earliestChatDay !== null && (minDay === null || earliestChatDay < minDay)) minDay = earliestChatDay;
    rangeStart = minDay ?? utcDay(now);
  }

  return {
    range: input.range,
    scope: input.scope,
    project_id: input.projectId,
    generated_at: now.toISOString(),
    range_start: rangeStart,
    range_end: utcDay(now),
    summary: {
      avg_cycle_s: avgCycle,
      median_cycle_s: medCycle,
      waiting_share: waitingShare,
      total_tokens: totalTokens,
      peak_day: peakDay,
      waiting_count: waitingRows.length,
      waiting_longest_s: waitingNow.find((r) => r.waiting_s !== null)?.waiting_s ?? null,
      waiting_avg_s:
        waitingDurations.length > 0 ? secs(waitingDurations.reduce((a, t) => a + (nowMs - t), 0) / waitingDurations.length) : null,
      waiting_oldest:
        waitingNow.length > 0 ? { public_id: waitingNow[0]!.public_id, title: waitingNow[0]!.title } : null,
      completed_count: completedCount,
      failed_count: failedCount,
      cancelled_count: cancelledCount,
    },
    status_distribution: TASK_STATUSES.map((status) => ({ status, count: statusCounts.get(status) ?? 0 })),
    daily,
    duration_histogram: {
      buckets: DURATION_BUCKETS.map((b, i) => ({ label: b.label, min_s: b.min_s, max_s: b.max_s, count: bucketCounts[i]! })),
      tail_share: tailShare,
    },
    priority_avg: priorityAvg,
    failure_reasons: FAILURE_CATEGORIES.map((reason) => ({ reason, count: failureCounts.get(reason) ?? 0 })),
    waiting_now: waitingNow,
    time_composition: {
      segments: TIME_COMPOSITION_KEYS.map((key) => ({
        key,
        seconds: Math.round(compSeconds[key] * 10) / 10,
        share: compTotal > 0 ? Math.min(1, Math.round((compSeconds[key] / compTotal) * 10000) / 10000) : null,
      })),
      exact_tasks: exactTasks,
      approximate_tasks: approximateTasks,
    },
    tokens: {
      by_model: byModelSorted,
      by_project: byProject,
      // T-125 合并口径：chat=对话侧合计（不入四列分列）；total=任务四列+对话
      total: { ...tokensTotal, chat: chatTokensTotal, total: accTotal(tokensTotal) + chatTokensTotal },
      cost_usd_ref: hasCost ? Math.round(costRef * 100) / 100 : null,
    },
  };
}