import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { STATS_RANGES, STATS_SCOPES, type StatsScope } from '@taskrelay/shared';
import { authenticateBearer } from '../auth/middleware.js';
import { getProject } from '../db/repositories.js';
import { buildStatsOverview } from '../services/stats-service.js';

/**
 * 统计看板路由（T-110 一期）：GET /api/stats/overview——两级权限。
 * 普通用户恒 mine（仅聚合自己的任务；传 scope=global 静默降级，无提权面）；
 * 管理员 global（默认）/mine 可切 + 任意项目下钻。项目下钻沿用 IDOR 不变量：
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

export async function statsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/stats/overview', { preHandler: pre }, (req, reply) => {
    const parsed = StatsOverviewQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const q = parsed.data;
    const isAdmin = req.user!.role === 'admin';
    // 范围裁定：管理员缺省 global（平台健康度视角）、可切 mine；普通用户恒 mine（防御性强制）
    const scope: StatsScope = isAdmin ? (q.scope ?? 'global') : 'mine';
    const projectId = q.project_id ?? null;
    if (projectId !== null) {
      const project = isAdmin
        ? (req.server.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId) as { id: number } | undefined)
        : getProject(req.server.db, projectId, req.user!.id);
      if (!project) return reply.code(404).send({ error: 'not_found' });
    }
    return buildStatsOverview(req.server.db, {
      range: q.range ?? '30d',
      scope,
      userId: req.user!.id,
      projectId,
    });
  });
}