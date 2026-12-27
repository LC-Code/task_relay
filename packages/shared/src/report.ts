import { z } from 'zod';
import { TASK_STATUSES } from './constants.js';
import { STATS_SCOPES } from './stats.js';

/**
 * 工作报告 DTO（T-138）：按「时间段 × 项目 × Agent」汇总工作内容的两档契约。
 * ① 结构聚合版（GET /api/stats/report，即时生成、不依赖 agent）：四段结构 =
 *    抬头总览 overview / 已完成工作 completed / 失败与受阻 failures / 待跟进 pending；
 * ② AI 叙述版（POST+GET /api/stats/report/summary，经 agent 纯对话链路生成、hub 缓存）。
 * 口径：业务向——不含 token/cost/耗时等统计口径（将来需要再加）；
 * 时间窗 = 任务 created_at 队列（与统计看板同口径），from/to 为 UTC 日键 'YYYY-MM-DD'
 * （双闭区间：to 日整天计入；from==to = 单日；缺省 = 该侧不限）；
 * archived 任务计入（报告 = 工作内容全景，归档是治理动作非工作否定；与统计看板
 * 「不计 archived」口径有意不同）；kind='task' 与统计一致。
 * 权限沿用统计两级（普通用户恒 mine、管理员 global/mine + 项目下钻），归属违规一律 404。
 */

/** AI 总结回合的 chat_assign.chat_id 偏移基址：报告回合 chat_id = 基址 + report_summaries.id。
 *  与 chat_sessions.id 自增空间天然隔离（真实会话 id 远达不到 1e9），gateway 据此把
 *  chat_reply/chat_fail 分流到报告总结处理——agent 端零改动（chat_id 对执行侧是不透明值）。 */
export const REPORT_CHAT_ID_BASE = 1_000_000_000;

/** 日键形状（UTC 'YYYY-MM-DD'；路由层 query/body 校验共用） */
export const REPORT_DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
export const ReportDateSchema = z.string().regex(REPORT_DATE_SHAPE);

/** AI 总结状态：none=无记录 / pending=生成中（agent 回合在跑）/ ready=已生成 / failed=失败可重试 */
export const REPORT_SUMMARY_STATUSES = ['none', 'pending', 'ready', 'failed'] as const;
export type ReportSummaryStatus = (typeof REPORT_SUMMARY_STATUSES)[number];

/** 报告任务条目（业务向：标题/状态/结果摘要或错误原因/起止时间；无 token/cost/耗时） */
export const ReportTaskItemSchema = z
  .object({
    public_id: z.string(),
    title: z.string(),
    status: z.enum(TASK_STATUSES),
    project_id: z.number().int(),
    project_name: z.string(),
    agent_id: z.number().int().nullable(),
    agent_name: z.string().nullable(),
    /** 创建时间（ISO 归一；DB 双格式解析失败时保留原值） */
    created_at: z.string(),
    /** 开始执行时间（未跑过 → null） */
    started_at: z.string().nullable(),
    /** 完成/终结时间（未终态 → null） */
    finished_at: z.string().nullable(),
    /** 执行结果摘要（done 任务的正文主体；其余状态通常 null） */
    result_summary: z.string().nullable(),
    /** 失败/取消原因（failed 任务含 error 原文；其余通常 null） */
    error: z.string().nullable(),
  })
  .strict();
export type ReportTaskItem = z.infer<typeof ReportTaskItemSchema>;

/** 抬头总览计数（web 抬头句「本期完成 N 项，失败 M 项，待确认 K 项」数据源）：
 *  queued = pending+assigned（排队待认领）；other = interrupted 等非终态余量 */
export const WorkReportOverviewSchema = z
  .object({
    total: z.number().int().nonnegative(),
    done: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    waiting_confirm: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    other: z.number().int().nonnegative(),
  })
  .strict();
export type WorkReportOverview = z.infer<typeof WorkReportOverviewSchema>;

/** GET /api/stats/report 完整响应（聚合版；生效筛选回显——非管理员 scope 恒 mine 服务端强制） */
export const WorkReportSchema = z
  .object({
    scope: z.enum(STATS_SCOPES),
    from: z.string().nullable(),
    to: z.string().nullable(),
    project_id: z.number().int().nullable(),
    agent_id: z.number().int().nullable(),
    /** 响应生成时刻（ISO） */
    generated_at: z.string(),
    overview: WorkReportOverviewSchema,
    /** 一、已完成工作（status=done；含 result_summary） */
    completed: z.array(ReportTaskItemSchema),
    /** 二、失败与受阻（status=failed/cancelled；failed 含 error 原文） */
    failures: z.array(ReportTaskItemSchema),
    /** 三、待跟进（全部非终态：running/waiting_confirm/queued/interrupted） */
    pending: z.array(ReportTaskItemSchema),
  })
  .strict();
export type WorkReport = z.infer<typeof WorkReportSchema>;

/** GET /api/stats/report/summary 响应（AI 总结状态 + 缓存产物；范围回显同 WorkReport） */
export const ReportSummaryResponseSchema = z
  .object({
    scope: z.enum(STATS_SCOPES),
    from: z.string().nullable(),
    to: z.string().nullable(),
    project_id: z.number().int().nullable(),
    agent_id: z.number().int().nullable(),
    status: z.enum(REPORT_SUMMARY_STATUSES),
    /** 叙述正文（Markdown；仅 ready） */
    summary: z.string().nullable(),
    /** 失败原因码（仅 failed：timeout/agent 回传 reason 等） */
    error: z.string().nullable(),
    /** 生成完成时刻（ISO；仅 ready） */
    generated_at: z.string().nullable(),
  })
  .strict();
export type ReportSummaryResponse = z.infer<typeof ReportSummaryResponseSchema>;

/** POST /api/stats/report/summary 请求体（筛选与 GET 同构 + force=忽略缓存重新生成） */
export const ReportSummaryRequestSchema = z
  .object({
    /** 范围（仅管理员生效；普通用户强制 mine——服务端裁定） */
    scope: z.enum(STATS_SCOPES).optional(),
    from: ReportDateSchema.optional(),
    to: ReportDateSchema.optional(),
    project_id: z.number().int().min(1).optional(),
    /** Agent 过滤（范围内任务按 agent_id 圈定；派发叙述 agent 另选——见 hub 路由注释） */
    agent_id: z.number().int().min(1).optional(),
    /** true = 忽略已有缓存强制重新生成（pending 中仍返回 pending 不重复派发） */
    force: z.boolean().optional(),
  })
  .strict();
export type ReportSummaryRequest = z.infer<typeof ReportSummaryRequestSchema>;