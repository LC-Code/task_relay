import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { REPORT_DATE_SHAPE, STATS_RANGES, STATS_SCOPES, type StatsScope } from '@taskrelay/shared';
import { authenticateBearer } from '../auth/middleware.js';
import { getAgentById, getProject } from '../db/repositories.js';
import { buildStatsOverview } from '../services/stats-service.js';
import { chatAssignWorkdir } from '../services/workdir.js';
import * as reportService from '../services/report-service.js';
import { wsHub } from '../ws/gateway.js';
import type { AgentRow } from '../db/types.js';

/**
 * 统计看板路由（T-110 一期）：GET /api/stats/overview——两级权限。
 * 工作报告路由（T-138）：GET /api/stats/report（聚合版即时）+ GET/POST /api/stats/report/summary
 * （AI 叙述版：状态查询 / 派发生成）——权限沿用统计两级语义；归属违规一律 404。
 * 普通用户恒 mine（仅聚合自己的任务；传 scope=global 静默降级，无提权面）；
 * 管理员 global（缺省）/mine 可切 + 任意项目下钻。项目下钻沿用 IDOR 不变量：
 * 非属主/不存在项目一律 404（not_found 语义，不给 403）。
 */

const pre = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
  await authenticateBearer(req, reply);
};

const StatsOverviewQuery = z
  .object({
    /** 时间范围（缺省 30d）；口径=任务创建时间队列 */
    range: z.enum(STATS_RANGES).optional(),
    /** 范围（仅管理员生效；普通用户强制 mine） */
    scope: z.enum(STATS_SCOPES).optional(),
    /** 项目下钻（归属校验：普通用户须属主，管理员须存在） */
    project_id: z.coerce.number().int().min(1).optional(),
  })
  .strict();

/** 报告筛选 query（GET 两端点共用；from/to 为 UTC 日键双闭区间，缺省=该侧不限） */
const ReportFiltersQuery = z
  .object({
    scope: z.enum(STATS_SCOPES).optional(),
    from: z.string().regex(REPORT_DATE_SHAPE).optional(),
    to: z.string().regex(REPORT_DATE_SHAPE).optional(),
    project_id: z.coerce.number().int().min(1).optional(),
    agent_id: z.coerce.number().int().min(1).optional(),
  })
  .strict();

/** 范围裁定（统计/报告共用）：管理员 scope 参数可切（缺省 global），普通用户强制 mine */
function resolveScope(isAdmin: boolean, requested: StatsScope | undefined): StatsScope {
  return isAdmin ? (requested ?? 'global') : 'mine';
}

/** 项目下钻归属校验（统计/报告共用）：普通用户须属主、管理员须存在；违者 false → 404 */
function projectAccessible(req: FastifyRequest, projectId: number, isAdmin: boolean): boolean {
  return isAdmin
    ? req.server.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId) !== undefined
    : getProject(req.server.db, projectId, req.user!.id) !== null;
}

/** 日键真实有效性（正则挡形状、此处挡历法非法值如 2026-02-30：UTC 往返一致才合法） */
function validDayKey(d: string): boolean {
  const t = Date.parse(`${d}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
}

/** 报告筛选归一（query/body → 过滤维度）：非法日期/from>to → null（调用方 400）；scope 原样透出（范围裁定在调用方） */
function normalizeFilters(q: {
  scope?: StatsScope;
  from?: string;
  to?: string;
  project_id?: number;
  agent_id?: number;
}): { from: string | null; to: string | null; projectId: number | null; agentId: number | null } | null {
  const from = q.from ?? null;
  const to = q.to ?? null;
  if ((from !== null && !validDayKey(from)) || (to !== null && !validDayKey(to))) return null;
  if (from !== null && to !== null && from > to) return null;
  return { from, to, projectId: q.project_id ?? null, agentId: q.agent_id ?? null };
}

export async function statsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/stats/overview', { preHandler: pre }, (req, reply) => {
    const parsed = StatsOverviewQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const q = parsed.data;
    const isAdmin = req.user!.role === 'admin';
    // 范围裁定：管理员缺省 global（平台健康度视角）、可切 mine；普通用户恒 mine（防御性强制）
    const scope: StatsScope = isAdmin ? (q.scope ?? 'global') : 'mine';
    const projectId = q.project_id ?? null;
    if (projectId !== null && !projectAccessible(req, projectId, isAdmin)) return reply.code(404).send({ error: 'not_found' });
    return buildStatsOverview(req.server.db, {
      range: q.range ?? '30d',
      scope,
      userId: req.user!.id,
      projectId,
    });
  });

  /* ---------- 工作报告（T-138）：聚合版即时生成；AI 叙述版经 agent 纯对话链路 + 缓存 ---------- */

  /** 报告筛选公共裁定：参数校验（400）→ 范围强制（mine/global）→ 项目/Agent 归属（404）。
   *  Agent 过滤校验：普通用户须属主（IDOR 同项目语义）、管理员须存在；派发叙述 Agent 另选
   *  （POST 路径——过滤 Agent 只圈定任务范围，叙述者可为属主任一在线 Agent） */
  function resolveReportFilters(req: FastifyRequest, q: z.infer<typeof ReportFiltersQuery>): reportService.ReportQueryInput | { error: number } {
    const filters = normalizeFilters(q);
    if (filters === null) return { error: 400 };
    const isAdmin = req.user!.role === 'admin';
    // 范围裁定与统计同语义：管理员缺省 global、可切 mine；普通用户恒 mine（防御性强制）
    const scope = resolveScope(isAdmin, q.scope);
    if (filters.projectId !== null && !projectAccessible(req, filters.projectId, isAdmin)) return { error: 404 };
    if (filters.agentId !== null) {
      const agent = getAgentById(req.server.db, filters.agentId);
      if (!agent || (!isAdmin && agent.user_id !== req.user!.id)) return { error: 404 };
    }
    return { ...filters, scope, userId: req.user!.id };
  }

  /** 聚合版报告：即时生成（不依赖 agent；四段结构契约见 shared/report.ts） */
  app.get('/api/stats/report', { preHandler: pre }, (req, reply) => {
    const parsed = ReportFiltersQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const filters = resolveReportFilters(req, parsed.data);
    if ('error' in filters) return reply.code(filters.error).send({ error: filters.error === 404 ? 'not_found' : 'invalid_request' });
    return reportService.buildWorkReport(req.server.db, filters);
  });

  /** AI 总结状态查询（web 轮询端点）：无记录 → status=none；pending 懒过期后如实返回 */
  app.get('/api/stats/report/summary', { preHandler: pre }, (req, reply) => {
    const parsed = ReportFiltersQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const filters = resolveReportFilters(req, parsed.data);
    if ('error' in filters) return reply.code(filters.error).send({ error: filters.error === 404 ? 'not_found' : 'invalid_request' });
    reportService.expireStaleReportSummaries(req.server.db);
    const row = reportService.latestSummaryRow(req.server.db, req.user!.id, reportService.scopeKeyOf(filters));
    return reportService.toSummaryResponse(row, filters);
  });

  /** AI 总结生成（派发）：缓存 ready 且非 force → 直接返回；pending → 返回 pending 不重复派发；
   *  其余 → 聚合草稿经 chat_assign 纯对话通道派发属主在线 Agent（chat-runner：只读、不动 git），
   *  回传经 gateway 分流落缓存。无在线 Agent → 409 agent_offline（聚合版不受影响）；
   *  派发 Agent 无可用仓库路径 → 409 workdir_not_configured（先行拒绝，防回合悬挂到超时） */
  app.post('/api/stats/report/summary', { preHandler: pre }, (req, reply) => {
    const parsed = z
      .object({
        scope: z.enum(STATS_SCOPES).optional(),
        from: z.string().regex(REPORT_DATE_SHAPE).optional(),
        to: z.string().regex(REPORT_DATE_SHAPE).optional(),
        project_id: z.number().int().min(1).optional(),
        agent_id: z.number().int().min(1).optional(),
        force: z.boolean().optional(),
      })
      .strict()
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const body = parsed.data;
    const filters = resolveReportFilters(req, body);
    if ('error' in filters) return reply.code(filters.error).send({ error: filters.error === 404 ? 'not_found' : 'invalid_request' });

    const db = req.server.db;
    reportService.expireStaleReportSummaries(db);
    const scopeKey = reportService.scopeKeyOf(filters);
    const existing = reportService.latestSummaryRow(db, req.user!.id, scopeKey);
    // 缓存命中：pending → 原样返回（不重复派发）；ready 且非 force → 直接返回叙述
    if (existing !== null && existing.status === 'pending') {
      return reportService.toSummaryResponse(existing, filters);
    }
    if (existing !== null && existing.status === 'ready' && body.force !== true) {
      return reportService.toSummaryResponse(existing, filters);
    }

    // 派发 Agent 选择：过滤 Agent（属主本人时）优先，回退属主在线 Agent 序（项目过滤内优先）；
    // 连接存活经 wsHub.agentConnected 复核（DB online 但断连不算可用——同聊天派发语义）。
    // 候选恒按属主过滤——叙述 Agent 只服务请求者本人的总结缓存
    const candidateIds: number[] = [];
    if (body.agent_id !== undefined) {
      const filtered = getAgentById(db, body.agent_id);
      if (filtered && filtered.user_id === req.user!.id) candidateIds.push(filtered.id);
    }
    for (const id of reportService.listOnlineSummaryAgentIds(db, req.user!.id, filters.projectId)) {
      if (!candidateIds.includes(id)) candidateIds.push(id);
    }
    const dispatchId = candidateIds.find((id) => wsHub.agentConnected(id));
    if (dispatchId === undefined) return reply.code(409).send({ error: 'agent_offline' });
    const agent = getAgentById(db, dispatchId) as AgentRow;
    // workdir：派发 Agent 三级链解析（其所属项目回退）；皆缺 → 先行拒绝（chat_assign 空 workdir
    // 会被 agent 侧 schema 拒收导致回合悬挂，这里浮出为明确 409）
    const agentProject = getProject(db, agent.project_id, agent.user_id);
    const workdir = chatAssignWorkdir(agent, agentProject);
    if (workdir === '') return reply.code(409).send({ error: 'workdir_not_configured' });

    const report = reportService.buildWorkReport(db, filters);
    const prompt = reportService.fitPrompt(reportService.buildSummaryPrompt(report));
    const { frame } = reportService.beginSummaryTurn(db, { userId: req.user!.id, scopeKey, filters, agent, prompt, workdir });
    wsHub.agentSend(agent.id, frame);
    // beginSummaryTurn 已置 pending（复用/新插同键行）——回读即最新状态
    return reportService.toSummaryResponse(reportService.latestSummaryRow(db, req.user!.id, scopeKey), filters);
  });
}