import { z } from 'zod';
import { PRIORITIES, TASK_STATUSES } from './constants.js';

/**
 * 统计看板 DTO（T-110 一期）：GET /api/stats/overview 单一响应契约。
 * 维度与口径冻结（需求沟通定稿线框 v10）；布局为指引、实现可调。
 * 约定：时长一律秒（s，可为小数）；日期为 UTC 'YYYY-MM-DD'；
 * token 主口径 = 任务侧 modelUsage 聚合（cost_usd 降为参考口径 cost_usd_ref）。
 */

/** 时间范围筛选（冻结：7 天 / 30 天 / 全部；口径 = 任务创建时间 created_at 落在窗口内） */
export const STATS_RANGES = ['7d', '30d', 'all'] as const;
export type StatsRange = (typeof STATS_RANGES)[number];

/** 统计范围：global = 全体用户（仅管理员可用）/ mine = 当前用户本人任务（普通用户恒 mine） */
export const STATS_SCOPES = ['global', 'mine'] as const;
export type StatsScope = (typeof STATS_SCOPES)[number];

/** 完成时长直方图分桶（冻结口径）：区间 [min_s, max_s) 左闭右开；max_s=null 无上界 */
export const DURATION_BUCKETS = [
  { label: '<10m', min_s: 0, max_s: 600 },
  { label: '10-60m', min_s: 600, max_s: 3600 },
  { label: '1-4h', min_s: 3600, max_s: 14400 },
  { label: '4-12h', min_s: 14400, max_s: 43200 },
  { label: '>12h', min_s: 43200, max_s: null },
] as const;

/** 失败原因分布桶（冻结口径四类）：idle_timeout=活性熔断（T-102）/ timeout=墙钟兜底 /
 *  executor_error=执行报错（其余 fail 原因归并入此）/ cancelled=取消（非失败，同块对照呈现） */
export const FAILURE_CATEGORIES = ['idle_timeout', 'timeout', 'executor_error', 'cancelled'] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

/** 周期时间构成阶段键：executing=执行（running）/ waiting_confirm=待确认停留 /
 *  queued=排队待认领（pending+assigned）/ other=其他（interrupted 等） */
export const TIME_COMPOSITION_KEYS = ['executing', 'waiting_confirm', 'queued', 'other'] as const;
export type TimeCompositionKey = (typeof TIME_COMPOSITION_KEYS)[number];

/** 顶部细数字摘要条：平均周期（中位·待确认占比）· 累计 Tokens（峰值日）· 待确认积压（数+最久） */
export const StatsSummarySchema = z
  .object({
    /** 平均完成周期秒（created_at→finished_at，含待确认停留段；仅 done 且有 started/finished 的任务入样） */
    avg_cycle_s: z.number().nonnegative().nullable(),
    /** 中位完成周期秒（同口径） */
    median_cycle_s: z.number().nonnegative().nullable(),
    /** 待确认停留占周期比例 0..1（state_log 聚合；历史任务无流转记录按 0 近似）；无样本 → null */
    waiting_share: z.number().min(0).max(1).nullable(),
    /** 累计 tokens（窗口内任务 modelUsage 四列合计 + 对话回合 model_usage 合计——T-125 合并口径） */
    total_tokens: z.number().int().nonnegative(),
    /** 峰值日（单日 token 量最大的一天，含对话侧；并列取更早日期） */
    peak_day: z.object({ date: z.string(), tokens: z.number().int().nonnegative() }).nullable(),
    /** 当前待确认积压（不受时间范围过滤——存量口径） */
    waiting_count: z.number().int().nonnegative(),
    /** 当前积压最久停留秒（waiting_since 最早者）；无积压 → null */
    waiting_longest_s: z.number().nonnegative().nullable(),
    /** 当前积压平均停留秒；无积压 → null */
    waiting_avg_s: z.number().nonnegative().nullable(),
    /** 当前积压最久任务（点击跳任务详情） */
    waiting_oldest: z.object({ public_id: z.string(), title: z.string() }).nullable(),
    /** 窗口内终态计数（done/failed/cancelled——失败分布块头部数字） */
    completed_count: z.number().int().nonnegative(),
    failed_count: z.number().int().nonnegative(),
    cancelled_count: z.number().int().nonnegative(),
  })
  .strict();

/** 当前任务状态分布（存量口径，不受时间范围过滤；archived 任务不计——看板治理态非工作状态） */
export const StatsStatusCountSchema = z
  .object({ status: z.enum(TASK_STATUSES), count: z.number().int().nonnegative() })
  .strict();
export type StatsStatusCount = z.infer<typeof StatsStatusCountSchema>;

/** 热力图单日行（每日任务量与 token；仅返回有活动（tasks>0 或 tokens>0）的日期，升序）。
 *  口径 = 创建日队列：当日创建的任务数及其终态/token 归到当日；tokens 含对话侧
 *  （T-125：对话回合按消息落库日归当日——可出现 tasks=0 而 tokens>0 的纯对话日） */
export const StatsDailyRowSchema = z
  .object({
    date: z.string(),
    tasks: z.number().int().nonnegative(),
    done: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative(),
  })
  .strict();
export type StatsDailyRow = z.infer<typeof StatsDailyRowSchema>;

/** 完成时长直方图桶（分桶边界见 DURATION_BUCKETS；count=落入该桶的完成周期任务数） */
export const StatsDurationBucketSchema = z
  .object({
    label: z.string(),
    min_s: z.number(),
    max_s: z.number().nullable(),
    count: z.number().int().nonnegative(),
  })
  .strict();

/** 各优先级平均完成时长（priority 现成列，零 schema 改动；无样本优先级 avg_s=null） */
export const StatsPriorityAvgSchema = z
  .object({
    priority: z.enum(PRIORITIES),
    avg_s: z.number().nonnegative().nullable(),
    count: z.number().int().nonnegative(),
  })
  .strict();

/** 失败原因分布（四类冻结口径；零计数桶也返回——图形化读数为完整轴） */
export const StatsFailureCountSchema = z
  .object({ reason: z.enum(FAILURE_CATEGORIES), count: z.number().int().nonnegative() })
  .strict();

/** 当前待确认最久任务列表行（waiting_since 升序；waiting_since 缺失的存量行 waiting_s=null 排末尾） */
export const StatsWaitingRowSchema = z
  .object({
    public_id: z.string(),
    title: z.string(),
    priority: z.enum(PRIORITIES),
    project_id: z.number().int(),
    waiting_s: z.number().nonnegative().nullable(),
  })
  .strict();

/** 时间构成扇区（seconds=该阶段累计时长；share=占比 0..1，总时长 0 → null） */
export const StatsCompositionSegmentSchema = z
  .object({
    key: z.enum(TIME_COMPOSITION_KEYS),
    seconds: z.number().nonnegative(),
    share: z.number().min(0).max(1).nullable(),
  })
  .strict();

/** 周期时间构成：state_log 流转记录聚合各阶段时长占比；无流转记录的存量任务用
 *  created/started/finished 近似（approximate_tasks 计数标注，web 侧注记口径） */
export const StatsTimeCompositionSchema = z
  .object({
    segments: z.array(StatsCompositionSegmentSchema),
    exact_tasks: z.number().int().nonnegative(),
    approximate_tasks: z.number().int().nonnegative(),
  })
  .strict();

/** token 按模型聚合行（T-125 二期：任务+对话合并口径）。
 *  input/output/cache_read/cache_creation = 任务侧 modelUsage 四列分列（对话侧不细分四列）；
 *  chat = 对话侧该模型合计（chat_messages.model_usage_json 聚合；历史回合无 usage → 0）；
 *  total = 任务侧四列合计 + chat（合并值，与 summary.total_tokens / by_project.total 同口径） */
export const StatsModelTokensSchema = z
  .object({
    model: z.string(),
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cache_read: z.number().int().nonnegative(),
    cache_creation: z.number().int().nonnegative(),
    chat: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  })
  .strict();

/** token 按项目聚合行（下钻/全局视角的项目分布；按 total 降序，hub 侧截前 10） */
export const StatsProjectTokensSchema = z
  .object({
    project_id: z.number().int(),
    name: z.string(),
    total: z.number().int().nonnegative(),
  })
  .strict();

/** token 明细（T-125 二期：任务侧+对话侧合并口径）：by_model 按 total 降序；
 *  cost_usd_ref = 任务 cost_usd 合计（SDK 上报实际成本，仅作参考口径，非 token×价表估算；对话侧无 cost 上报不入此列） */
export const StatsTokensSchema = z
  .object({
    by_model: z.array(StatsModelTokensSchema),
    by_project: z.array(StatsProjectTokensSchema),
    total: StatsModelTokensSchema.omit({ model: true }),
    cost_usd_ref: z.number().nonnegative().nullable(),
  })
  .strict();

/** GET /api/stats/overview 完整响应（维度冻结清单：状态分布/每日热力/直方图/优先级时长/
 *  失败分布/待确认积压与最久/时间构成/token 明细/摘要条；筛选=range+scope+project_id） */
export const StatsOverviewResponseSchema = z
  .object({
    /** 生效筛选回显（非管理员 scope 恒 mine——服务端强制） */
    range: z.enum(STATS_RANGES),
    scope: z.enum(STATS_SCOPES),
    project_id: z.number().int().nullable(),
    /** 响应生成时刻（ISO；web 顶栏「最近刷新」） */
    generated_at: z.string(),
    /** 窗口起始日（7d/30d=截正日；all=最早任务创建日；无任务=今日）——热力图网格起点 */
    range_start: z.string(),
    /** 窗口结束日（今日，UTC）——热力图网格终点 */
    range_end: z.string(),
    summary: StatsSummarySchema,
    status_distribution: z.array(StatsStatusCountSchema),
    daily: z.array(StatsDailyRowSchema),
    duration_histogram: z
      .object({
        buckets: z.array(StatsDurationBucketSchema),
        /** 尾部占比：>12h 桶计数 / 总样本；无样本 → null */
        tail_share: z.number().min(0).max(1).nullable(),
      })
      .strict(),
    priority_avg: z.array(StatsPriorityAvgSchema),
    failure_reasons: z.array(StatsFailureCountSchema),
    /** 当前待确认最久任务（top 5，waiting_since 升序）——点击跳任务详情 */
    waiting_now: z.array(StatsWaitingRowSchema),
    time_composition: StatsTimeCompositionSchema,
    tokens: StatsTokensSchema,
  })
  .strict();
export type StatsOverview = z.infer<typeof StatsOverviewResponseSchema>;
export type StatsSummary = z.infer<typeof StatsSummarySchema>;
export type StatsDurationHistogram = z.infer<typeof StatsOverviewResponseSchema>['duration_histogram'];
export type StatsTokens = z.infer<typeof StatsTokensSchema>;