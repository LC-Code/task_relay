import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CancelTaskRequestSchema,
  CreateTaskRequestSchema,
  TEXT_MAX,
  TITLE_MAX,
  PRIORITIES,
  LIMITS,
  MessageReplySchema,
  ScheduleRequestSchema,
  PERMISSION_MODES,
  AgentRepoPathReportSchema,
  REMOTES_MAX,
  REMOTE_URL_MAX,
  isRemoteUrlSafe,
  parseStringArrayJson,
} from '@taskrelay/shared';
import { authenticateBearer } from '../auth/middleware.js';
import { createHash, randomBytes } from 'node:crypto';
import { signSession } from '../auth/tokens.js';
import { generateAgentToken, hashAgentToken, encryptAgentToken, decryptAgentToken } from '../auth/tokens.js';
import * as repo from '../db/repositories.js';
import type { ArtifactRow, CreateScheduleInput, ScheduleRow, UploadRow } from '../db/types.js';
import * as taskService from '../services/task-service.js';
import { resolveAssignWorkdir } from '../services/workdir.js';
import { EXEC_REST_DEFAULT, EXEC_REST_MAX, listProjectExecutions } from '../services/execution-history.js';
import { detectMime, downloadMeta, sanitizeFilename, uploadArtifact, applySvgDownloadGuard } from '../services/artifact-service.js';
import { materializeChatSvgUploads } from '../services/chat-svg.js';
import { getChatSessionRow, toChatMessageDTO } from '../services/chat-service.js';
import { isTerminal, agentUpgradeStatus, parseDiffFileMeta } from '@taskrelay/shared';
import type { TaskStatus, CacheClearedAck } from '@taskrelay/shared';
import { wsHub } from '../ws/gateway.js';
import { cronMinIntervalOk, cronValid } from '../scheduler/index.js';
import { loadBaselineSha256, loadBaselineVersion } from '../install/version.js';
import { UPGRADE_TARBALL_SRC, isInflightUpgrade, parseCaps, parseUpgradeInfo, setUpgradeState } from '../services/upgrade-service.js';

const SCHEDULE_PER_USER_CAP = 20;
const ACTIVE_TASK_CAP = 200;

/** T-113：/api/agent/* 机器流量（agent token）独立高配额——全局 120/分为浏览器流量预算，
 *  并发任务/聊天回合拉附件（GET uploads/artifacts）极易撞线致 image_download_failed: http_429。
 *  trustProxy 已开（app.ts）按真实客户端分桶；登录等严格限速路由级覆盖不受影响 */
const AGENT_RATE_LIMIT = { max: 600, timeWindow: '1 minute' } as const;
const AGENT_RATE_LIMIT_CONFIG = { rateLimit: AGENT_RATE_LIMIT };

/** T-113：clear-cache REST 等待 cache_cleared ack 上限（ms）——超时收敛 504，断线收敛 409 */
const CLEAR_CACHE_ACK_TIMEOUT_MS = 10_000;

const pre = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
  await authenticateBearer(req, reply);
};

/** T-131 远程地址清单输入校验：有序字符串数组（首=主地址，其余镜像/多协议回退序）；
 *  逐条凭据形态校验（平台只存 URL 不落凭据）；空数组合法 = 清空清单 */
const RemotesListSchema = z
  .array(z.string().min(1).max(REMOTE_URL_MAX))
  .max(REMOTES_MAX)
  .refine((list) => list.every(isRemoteUrlSafe), { message: 'remote_url_credential' });

const ProjectSchema = z
  .object({
    name: z.string().min(1).max(200),
    /** T-131 可选回退缺省（'' 或缺省 = 未配置；Agent 未自报本地路径时的缺省工作目录） */
    repo_path: z.string().max(4096).optional(),
    /** T-131 项目级远程仓库地址清单（主 + 镜像/多协议；只存 URL 不存凭据） */
    remotes: RemotesListSchema.optional(),
    base_branch: z.string().min(1).max(200),
    /** 合入分支（T-114 worktree 隔离）：缺省 → 有效值取 base_branch（合回主分支=现状语义） */
    merge_branch: z.string().min(1).max(200).optional(),
    /** 项目级测试门命令（T-114）：合并前 worktree 内执行；缺省 → 跳过测试门 */
    test_command: z.string().min(1).max(2000).optional(),
    color: z.string().max(20).optional(),
    description: z.string().max(2000).optional(),
  })
  .strict();

const AgentCreateSchema = z
  .object({
    name: z.string().min(1).max(200),
    project_id: z.number().int().min(0),
    description: z.string().max(2000).optional(),
    location: z.string().max(100).optional(),
  })
  .strict();

/** 编辑端点：strict 白名单字段；空 body 拒绝；max_concurrency 对齐协议上限 8 */
const AgentUpdateSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    project_id: z.number().int().min(1).optional(),
    description: z.string().max(2000).nullable().optional(),
    location: z.string().max(100).nullable().optional(),
    max_concurrency: z.number().int().min(1).max(8).optional(),
    /** T-131 本地仓库路径 Web 手动覆盖（优先于 agent 自报值）；null = 清除覆盖回落自报链 */
    repo_path: z.string().min(1).max(4096).nullable().optional(),
  })
  .strict()
  .refine((o) => Object.keys(o).length > 0);

/** 安装配置（Web 侧 agent 记录 → 安装器生成 config/env/settings）：workdir/permission_mode 明文列，env/settings 加密 blob */
const AgentInstallConfigSchema = z
  .object({
    workdir: z.string().min(1).max(4096).nullable().optional(),
    permission_mode: z.enum(PERMISSION_MODES).optional(),
    env: z.record(z.string(), z.string()).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((o) => Object.keys(o).length > 0);

/** 项目编辑：strict 白名单字段；空 body 拒绝 */
const ProjectUpdateSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    /** T-131：'' 或 null = 清除回退缺省（派发三级链末位空 → agent 自报兜底） */
    repo_path: z.string().max(4096).nullable().optional(),
    /** T-131 远程地址清单整体覆盖（null = 清空清单；空数组 = 清空同义） */
    remotes: RemotesListSchema.nullable().optional(),
    base_branch: z.string().min(1).max(200).optional(),
    /** 合入分支（T-114）：null = 恢复缺省（有效值回落 base_branch） */
    merge_branch: z.string().min(1).max(200).nullable().optional(),
    /** 项目级测试门命令（T-114）：null = 清除（跳过测试门） */
    test_command: z.string().min(1).max(2000).nullable().optional(),
    color: z.string().max(20).nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
  })
  .strict()
  .refine((o) => Object.keys(o).length > 0);

/** 任务编辑：strict 白名单字段（与创建表单可编辑子集对齐）；空 body 拒绝；仅 pending 任务可编辑（服务层守卫） */
const TaskUpdateSchema = z
  .object({
    title: z.string().min(1).max(TITLE_MAX).optional(),
    description: z.string().max(TEXT_MAX).nullable().optional(),
    priority: z.enum(PRIORITIES).optional(),
    project_id: z.number().int().min(1).optional(),
    auto_commit_push: z.boolean().optional(),
  })
  .strict()
  .refine((o) => Object.keys(o).length > 0);

const TaskListQuery = z
  .object({
    status: z.string().max(32).optional(),
    project_id: z.coerce.number().int().min(0).optional(),
    agent_id: z.coerce.number().int().min(0).optional(),
    // 查询参数恒为字符串：z.coerce.boolean() 会把 'false' 判真（语义反转）→ 显式映射 true/false
    archived: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .optional()
      .transform((v) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : undefined)),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

/** 通知列表查询：limit 缺省 50、上限 200（非法查询参数回落缺省，不报错） */
const NotificationListQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(200).optional() })
  .strict();
const NOTIFICATIONS_DEFAULT_LIMIT = 50;

function notFound(reply: FastifyReply): void {
  void reply.code(404).send({ error: 'not_found' });
}

/** T-131 项目行输出：remotes_json 解析为有序数组附于行内（web 直接消费；列原文不外泄） */
function withRemotes<T extends { remotes_json: string | null }>(row: T): T & { remotes: string[] } {
  return { ...row, remotes: parseStringArrayJson(row.remotes_json) };
}

export async function restRoutes(app: FastifyInstance): Promise<void> {
  /* ---------- projects ---------- */
  app.get('/api/projects', { preHandler: pre }, (req) => ({
    projects: repo.listProjects(req.server.db, req.user!.id).map(withRemotes),
  }));

  app.post('/api/projects', { preHandler: pre }, async (req, reply) => {
    const parsed = ProjectSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const { remotes, ...rest } = parsed.data;
    const p = repo.createProject(req.server.db, {
      user_id: req.user!.id,
      ...rest,
      ...(remotes !== undefined ? { remotes_json: JSON.stringify(remotes) } : {}),
    });
    return reply.code(201).send({ project: withRemotes(p) });
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id', { preHandler: pre }, (req, reply) => {
    const id = Number(req.params.id);
    const p = repo.getProject(req.server.db, id, req.user!.id);
    if (!p) return notFound(reply);
    return { project: withRemotes(p) };
  });

  app.patch<{ Params: { id: string } }>('/api/projects/:id', { preHandler: pre }, async (req, reply) => {
    const db = req.server.db;
    const id = Number(req.params.id);
    if (!repo.getProject(db, id, req.user!.id)) return notFound(reply);
    const parsed = ProjectUpdateSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const sets: string[] = [];
    const vals: Array<string | null> = [];
    for (const key of ['name', 'repo_path', 'base_branch', 'merge_branch', 'test_command', 'color', 'description'] as const) {
      if (parsed.data[key] !== undefined) {
        sets.push(`${key} = ?`);
        // T-131：repo_path null = 清除回退缺省 → ''（存量列 NOT NULL 约束）
        vals.push(key === 'repo_path' && parsed.data[key] === null ? '' : (parsed.data[key] as string | null));
      }
    }
    // T-131 远程地址清单：整体覆盖（null/空数组 → NULL 列，parseStringArrayJson 兜底空数组）
    if (parsed.data.remotes !== undefined) {
      sets.push('remotes_json = ?');
      vals.push(parsed.data.remotes !== null && parsed.data.remotes.length > 0 ? JSON.stringify(parsed.data.remotes) : null);
    }
    db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'project_update', target: String(id), ip: req.ip });
    return { project: withRemotes(repo.getProject(db, id, req.user!.id)!) };
  });

  // 删除守卫：agents/tasks/schedules 任一引用即拒（三表 FK 无级联）
  app.delete<{ Params: { id: string } }>('/api/projects/:id', { preHandler: pre }, async (req, reply) => {
    const db = req.server.db;
    const id = Number(req.params.id);
    if (!repo.getProject(db, id, req.user!.id)) return notFound(reply);
    const count = (sql: string): number => (db.prepare(sql).get(id) as { n: number }).n;
    const refs =
      count('SELECT COUNT(*) AS n FROM agents WHERE project_id = ?') +
      count('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?') +
      count('SELECT COUNT(*) AS n FROM schedules WHERE project_id = ?');
    if (refs > 0) return reply.code(409).send({ error: 'project_in_use' });
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'project_delete', target: String(id), ip: req.ip });
    return reply.code(204).send();
  });

  /** 项目执行记录（T-8 Hub 级）：近期终态任务（done/failed/cancelled），同项目路由 IDOR 语义（非属主 404） */
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/api/projects/:id/executions', { preHandler: pre }, (req, reply) => {
    const id = Number(req.params.id);
    if (!repo.getProject(req.server.db, id, req.user!.id)) return notFound(reply);
    const raw = Number(req.query.limit);
    const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, EXEC_REST_MAX) : EXEC_REST_DEFAULT;
    return { executions: listProjectExecutions(req.server.db, id, req.user!.id, limit) };
  });

  /* ---------- agents ---------- */
  // 升级可见性（docs/agent-upgrade.md §3/§4 一期 + §6 二期）：基线 = 自己下发 tarball 的 VERSION；
  // 每行输出 upgrade_status（latest/behind/ahead/unknown）+ needs_upgrade 标记（behind 即 true）
  // + upgrade_state/upgrade_info（推送状态机与详情：draining 等待清单 / failed stage+error）+ caps（回滚/推送能力）。
  app.get('/api/agents', { preHandler: pre }, (req) => {
    const baseline = loadBaselineVersion();
    return {
      agents: repo.listAgents(req.server.db, req.user!.id).map((a) => {
        const upgrade_status = agentUpgradeStatus(a.version, baseline);
        return {
          ...a,
          token_hash: undefined,
          token_enc: undefined,
          caps_json: undefined,
          upgrade_state_json: undefined,
          caps: parseCaps(a.caps_json),
          upgrade_state: a.upgrade_state,
          upgrade_info: parseUpgradeInfo(a.upgrade_state_json),
          upgrade_status,
          needs_upgrade: upgrade_status === 'behind',
          // T-131 弱校验警告解析数组（覆盖原 JSON 字符串列输出；web 直接渲染）
          repo_path_warnings: parseStringArrayJson(a.repo_path_warnings),
        };
      }),
    };
  });

  /**
   * 强制升级（docs/agent-upgrade.md §8，人工决断 + 回滚闭环）：drain 等待过久时管理员触发——
   * 取消该 agent 在跑/待确认任务（复用 cancelTask 主表合法迁移 + 既有 cancel 帧中断路径）→
   * 下发 upgrade{force:true}（agent：中断 executor → 回滚更改（§7）→ 回滚失败中止升级 → 才换包重启）。
   * IDOR：非属主 404；前置：在线 + caps + 落后（ahead/最新 409 nothing_to_upgrade 防降级/无意义）。
   */
  app.post<{ Params: { id: string } }>('/api/agents/:id/force-upgrade', { preHandler: pre }, async (req, reply) => {
    const id = Number(req.params.id);
    const agent = Number.isInteger(id) && id > 0 ? repo.getAgentById(req.server.db, id) : null;
    if (!agent || agent.user_id !== req.user!.id) return reply.code(404).send({ error: 'not_found' });
    if (agent.status !== 'online' || !wsHub.agentConnected(agent.id)) return reply.code(409).send({ error: 'agent_offline' });
    if (!parseCaps(agent.caps_json).includes('upgrade')) return reply.code(409).send({ error: 'upgrade_unsupported' });
    const baseline = loadBaselineVersion();
    const sha256 = loadBaselineSha256();
    if (!baseline || !sha256) return reply.code(409).send({ error: 'baseline_unavailable' });
    if (agentUpgradeStatus(agent.version, baseline) !== 'behind') return reply.code(409).send({ error: 'nothing_to_upgrade' });
    // 取消在跑/待确认任务（§8.2：running/waiting_confirm → cancelled；有工作区更改才需回滚，
    // pending/assigned 未执行无更改不触碰）。cancelTask 归属校验同属主（任务与 agent 同用户）。
    const rows = req.server.db
      .prepare("SELECT public_id FROM tasks WHERE agent_id = ? AND status IN ('running','waiting_confirm')")
      .all(agent.id) as Array<{ public_id: string }>;
    const cancelled: string[] = [];
    for (const row of rows) {
      const res = taskService.cancelTask(req.server.db, row.public_id, req.user!.id);
      if (!res.ok) continue; // 竞态兜底（他端已消解）：跳过
      cancelled.push(row.public_id);
      wsHub.agentSend(agent.id, { type: 'cancel', task_id: row.public_id }); // 既有 cancel 路径：中断 executor
      // T-δ 终态取消 pending 注入 → 属主实时下行
      for (const m of res.droppedInjects) {
        wsHub.pushUser(req.user!.id, { type: 'chat.event', session_id: m.chat_session_id, message: toChatMessageDTO(m) });
      }
    }
    // tasks = 被取消任务集（§8 回滚范围精确制）；上下文丢失时 agent 中止升级而非误滚无关任务
    wsHub.agentSend(agent.id, { type: 'upgrade', version: baseline, src: UPGRADE_TARBALL_SRC, sha256, force: true, tasks: cancelled });
    // 状态收尾：进行中（accepted/draining）保持（agent 接管后续帧更新）；否则置 pushed（派发排除即刻生效）
    if (!isInflightUpgrade(agent.upgrade_state)) setUpgradeState(req.server.db, agent.id, 'pushed');
    repo.insertAuditLog(req.server.db, {
      actor_id: req.user!.id,
      actor_type: 'user',
      action: 'agent_upgrade_force',
      target: String(agent.id),
      ip: req.ip,
    });
    app.log.info({ agentId: agent.id, cancelled }, 'force upgrade triggered (cancel + rollback + upgrade)');
    return { ok: true, cancelled };
  });

  /**
   * 清除 agent 本地附件缓存（T-113）：下发 cache_clear 帧 → agent 删除 attach-cache 目录 →
   * 回 cache_cleared ack → 本路由收敛后应答（UI 提示释放字节数）。
   * IDOR：属主或管理员可点，他人 404（not_found 语义）；前置：在线 + caps cache_clear
   * （旧 agent 无缓存模块，帧被安全忽略但 ack 永不会回，须前置拒绝不产生半态）。
   */
  app.post<{ Params: { id: string } }>('/api/agents/:id/clear-cache', { preHandler: pre }, async (req, reply) => {
    const id = Number(req.params.id);
    const agent = Number.isInteger(id) && id > 0 ? repo.getAgentById(req.server.db, id) : null;
    if (!agent || (agent.user_id !== req.user!.id && req.user!.role !== 'admin')) return reply.code(404).send({ error: 'not_found' });
    if (agent.status !== 'online' || !wsHub.agentConnected(agent.id)) return reply.code(409).send({ error: 'agent_offline' });
    if (!parseCaps(agent.caps_json).includes('cache_clear')) return reply.code(409).send({ error: 'cache_clear_unsupported' });
    let ack: CacheClearedAck;
    try {
      ack = await wsHub.requestCacheClear(agent.id, CLEAR_CACHE_ACK_TIMEOUT_MS);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'cache_clear_timeout';
      if (reason === 'agent_offline') return reply.code(409).send({ error: 'agent_offline' });
      if (reason === 'cache_clear_in_progress') return reply.code(409).send({ error: 'cache_clear_in_progress' });
      return reply.code(504).send({ error: 'cache_clear_timeout' });
    }
    repo.insertAuditLog(req.server.db, {
      actor_id: req.user!.id,
      actor_type: 'user',
      action: ack.ok ? 'agent_cache_clear' : 'agent_cache_clear_failed',
      target: String(agent.id),
      ip: req.ip,
    });
    if (!ack.ok) return reply.code(502).send({ error: 'cache_clear_failed' });
    app.log.info({ agentId: agent.id, freed_bytes: ack.freed_bytes ?? 0 }, 'agent attachment cache cleared');
    return { ok: true, freed_bytes: ack.freed_bytes ?? 0 };
  });

  /** T-131 手动重 clone 兜底（Web 侧）：下发 repo_sync 帧（workdir 三级链解析 + 远程地址清单）；
   *  agent 侧幂等 ensureRepo（本地缺失自动 clone 主优先镜像回退；已是 git 仓库跳过不碰本地更改）。
   *  IDOR：非属主 404；离线 409；workdir 三级链皆缺 409 workdir_not_configured；远程清单未登记
   *  409 remotes_not_configured（clone 无源）。旧 agent 不识别 repo_sync 帧（unknown-frame 安全忽略）。 */
  app.post<{ Params: { id: string } }>('/api/agents/:id/reclone', { preHandler: pre }, (req, reply) => {
    const db = req.server.db;
    const id = Number(req.params.id);
    const agent = Number.isInteger(id) && id > 0 ? repo.getAgentById(db, id) : null;
    if (!agent || (agent.user_id !== req.user!.id && req.user!.role !== 'admin')) return reply.code(404).send({ error: 'not_found' });
    if (agent.status !== 'online' || !wsHub.agentConnected(agent.id)) return reply.code(409).send({ error: 'agent_offline' });
    const project = repo.getProject(db, agent.project_id, agent.user_id);
    const remotes = parseStringArrayJson(project?.remotes_json);
    if (remotes.length === 0) return reply.code(409).send({ error: 'remotes_not_configured' });
    let workdir: string;
    try {
      workdir = resolveAssignWorkdir(agent, project);
    } catch {
      return reply.code(409).send({ error: 'workdir_not_configured' });
    }
    wsHub.agentSend(agent.id, { type: 'repo_sync', workdir, remotes });
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'agent_reclone', target: String(agent.id), ip: req.ip });
    return { ok: true };
  });

  app.post('/api/agents', { preHandler: pre }, async (req, reply) => {
    const parsed = AgentCreateSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    if (!repo.getProject(req.server.db, parsed.data.project_id, req.user!.id)) return notFound(reply);
    const { token, hash, mask } = generateAgentToken();
    // 加密落库（用户决策：接入命令自动带入 Key）；认证仍走 token_hash
    const tokenEnc = encryptAgentToken(req.server.jwtSecret as string, token);
    const agent = repo.createAgent(req.server.db, {
      user_id: req.user!.id,
      project_id: parsed.data.project_id,
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      location: parsed.data.location ?? null,
      token_hash: hash,
      token_enc: tokenEnc,
      key_mask: mask,
      allowed_workdirs: [],
      max_concurrency: 1,
    });
    repo.insertAuditLog(req.server.db, { actor_id: req.user!.id, actor_type: 'user', action: 'agent_create', target: String(agent.id), ip: req.ip });
    // 明文仅创建响应返回一次；落库为密文，属主可经 GET /api/agents/:id/token 取回
    return reply.code(201).send({ agent: { ...agent, token_hash: undefined, token_enc: undefined }, token });
  });

  app.get<{ Params: { id: string } }>('/api/agents/:id/token', { preHandler: pre }, async (req, reply) => {
    const db = req.server.db;
    const agent = repo.getAgentById(db, Number(req.params.id));
    if (!agent || agent.user_id !== req.user!.id) return notFound(reply);
    if (!agent.token_enc) return reply.code(409).send({ error: 'token_not_recoverable' });
    const token = decryptAgentToken(req.server.jwtSecret as string, agent.token_enc);
    if (token === null) return reply.code(409).send({ error: 'token_not_recoverable' });
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'agent_token_reveal', target: String(agent.id), ip: req.ip });
    return { token };
  });

  app.patch<{ Params: { id: string } }>('/api/agents/:id', { preHandler: pre }, async (req, reply) => {
    const db = req.server.db;
    const agent = repo.getAgentById(db, Number(req.params.id));
    if (!agent || agent.user_id !== req.user!.id) return notFound(reply);
    const parsed = AgentUpdateSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    if (parsed.data.project_id !== undefined && !repo.getProject(db, parsed.data.project_id, req.user!.id)) {
      return notFound(reply);
    }
    const sets: string[] = [];
    const vals: Array<string | number | null> = [];
    for (const key of ['name', 'project_id', 'description', 'location', 'max_concurrency', 'repo_path'] as const) {
      if (parsed.data[key] !== undefined) {
        sets.push(`${key} = ?`);
        vals.push(parsed.data[key] as string | number | null);
      }
    }
    db.prepare(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`).run(...vals, agent.id);
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'agent_update', target: String(agent.id), ip: req.ip });
    // T-131 本地路径覆盖落库后补触发派发：配置补齐前被拒派的任务（workdir_not_configured）
    // 立即有再触发源（否则 pending 任务要等下次 hello/建任务才派）
    if (parsed.data.repo_path !== undefined) wsHub.dispatchForAgent(agent.id);
    const updated = repo.getAgentById(db, agent.id);
    return { agent: { ...updated, token_hash: undefined, token_enc: undefined } };
  });

  // Web 侧写安装配置：安装器凭 agent token 经 GET /api/agent/install-config 拉取生成 config/env/settings
  app.put<{ Params: { id: string } }>('/api/agents/:id/install-config', { preHandler: pre }, async (req, reply) => {
    const db = req.server.db;
    const agent = repo.getAgentById(db, Number(req.params.id));
    if (!agent || agent.user_id !== req.user!.id) return notFound(reply);
    const parsed = AgentInstallConfigSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    if (parsed.data.workdir !== undefined) {
      db.prepare('UPDATE agents SET workdir = ? WHERE id = ?').run(parsed.data.workdir, agent.id);
    }
    if (parsed.data.permission_mode !== undefined) {
      db.prepare('UPDATE agents SET permission_mode = ? WHERE id = ?').run(parsed.data.permission_mode, agent.id);
    }
    if (parsed.data.env !== undefined || parsed.data.settings !== undefined) {
      let blob: Record<string, unknown> = {};
      if (agent.install_config_enc) {
        const plain = decryptAgentToken(req.server.jwtSecret as string, agent.install_config_enc);
        if (plain) {
          try {
            blob = JSON.parse(plain) as Record<string, unknown>;
          } catch {
            blob = {};
          }
        }
      }
      if (parsed.data.env !== undefined) blob.env = parsed.data.env;
      if (parsed.data.settings !== undefined) blob.settings = parsed.data.settings;
      db.prepare('UPDATE agents SET install_config_enc = ? WHERE id = ?')
        .run(encryptAgentToken(req.server.jwtSecret as string, JSON.stringify(blob)), agent.id);
    }
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'agent_install_config', target: String(agent.id), ip: req.ip });
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/reset-key', { preHandler: pre }, async (req, reply) => {
    const db = req.server.db;
    const agent = repo.getAgentById(db, Number(req.params.id));
    if (!agent || agent.user_id !== req.user!.id) return notFound(reply);
    const { token, hash, mask } = generateAgentToken();
    db.prepare('UPDATE agents SET token_hash = ?, key_mask = ?, token_enc = ? WHERE id = ?')
      .run(hash, mask, encryptAgentToken(req.server.jwtSecret as string, token), agent.id);
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'agent_reset_key', target: String(agent.id), ip: req.ip });
    return reply.code(201).send({ token }); // 一次性展示（PRD F2 轮换）
  });

  app.delete<{ Params: { id: string } }>('/api/agents/:id', { preHandler: pre }, async (req, reply) => {
    const db = req.server.db;
    const id = Number(req.params.id);
    const agent = repo.getAgentById(db, id);
    if (!agent || agent.user_id !== req.user!.id) return notFound(reply);
    const tasks = db
      .prepare("SELECT id, user_id, public_id, status FROM tasks WHERE agent_id = ? AND status IN ('running','waiting_confirm','assigned')")
      .all(id) as Array<{ id: number; user_id: number; public_id: string; status: string }>;
    for (const t of tasks) {
      repo.updateTaskStatus(db, t.id, t.user_id, [t.status], 'interrupted');
      wsHub.pushUser(t.user_id, { type: 'task.status', task_id: t.public_id, status: 'interrupted' });
    }
    // FK 悬空防护：先解除任务引用再删 agent
    db.prepare('UPDATE tasks SET agent_id = NULL WHERE agent_id = ?').run(id);
    wsHub.closeAgentConnection(id, 4403); // B6 吊销即时关闭活连接
    db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'agent_delete', target: String(id), ip: req.ip });
    return reply.code(204).send();
  });

  /* ---------- tasks ---------- */
  app.get('/api/tasks', { preHandler: pre }, (req) => {
    const parsed = TaskListQuery.safeParse(req.query);
    if (!parsed.success) return { tasks: [] };
    // schema 键 snake_case → service 参数 camelCase（过滤键名不匹配会静默失效）
    return {
      tasks: repo.listTasks(req.server.db, req.user!.id, {
        status: parsed.data.status,
        projectId: parsed.data.project_id,
        agentId: parsed.data.agent_id,
        archived: parsed.data.archived,
        limit: parsed.data.limit,
      }),
    };
  });

  app.post('/api/tasks', { preHandler: pre }, async (req, reply) => {
    const parsed = CreateTaskRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const activeCount = (req.server.db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND status IN ('pending','assigned','running')")
      .get(req.user!.id) as { n: number }).n;
    if (activeCount >= ACTIVE_TASK_CAP) return reply.code(429).send({ error: 'active_task_cap' });
    // 会话 SVG 围栏转存前置：先按 service 同语义校验会话归属（404；防落盘孤儿 svg uploads），
    // 再提取 Agent 消息中的 ```svg/```svg final 围栏净化落盘为 uploads 行，随建任务转任务附件
    let chatSvg: Awaited<ReturnType<typeof materializeChatSvgUploads>> = [];
    if (parsed.data.chat_session_id !== undefined && parsed.data.chat_session_id !== null) {
      const chat = getChatSessionRow(req.server.db, parsed.data.chat_session_id, req.user!.id);
      if (!chat || chat.project_id !== parsed.data.project_id) {
        return reply.code(404).send({ error: 'chat_session_not_found' });
      }
      chatSvg = await materializeChatSvgUploads(req.server.db, req.server.dataDir, req.user!.id, chat.id);
    }
    const res = taskService.createTaskForUser(req.server.db, req.user!.id, { ...parsed.data, chat_svg: chatSvg });
    if (!res.ok) {
      // not_found = 指定 Agent 归属校验失败（T-135 IDOR：非本项目/他人/不存在 → 404 不落库）
      const notFoundCodes = ['not_found', 'source_not_found', 'project_not_found', 'upload_not_found', 'chat_session_not_found'];
      // T-β 转化校验冲突（会话非 active / 被其他任务占用 / 回合进行中）→ 409（400 语义留给形状类）
      const conflictCodes = ['session_not_active', 'chat_session_occupied', 'turn_in_progress'];
      const status = notFoundCodes.includes(res.code) ? 404 : conflictCodes.includes(res.code) ? 409 : 400;
      return reply.code(status).send({ error: res.code });
    }
    wsHub.pushUser(req.user!.id, { type: 'task.created', task: res.task });
    wsHub.dispatchProject(res.task.project_id); // 建任务即触发在线 Agent 派发
    return reply.code(201).send({ task: res.task });
  });

  app.get<{ Params: { publicId: string } }>('/api/tasks/:publicId', { preHandler: pre }, (req, reply) => {
    const task = repo.getTaskByPublicId(req.server.db, req.params.publicId);
    if (!task || task.user_id !== req.user!.id) return notFound(reply);
    const tail = req.server.db
      .prepare('SELECT * FROM messages WHERE task_id = ? ORDER BY id DESC LIMIT 50')
      .all(task.id) as unknown[];
    // T-98 详情行瘦身：live_diff 全文不出详情接口（WS 帧同样只带清单）——改携 live_diff_files
    // 清单元数据（断线重连兜底同源）；全文仅 GET /api/tasks/:publicId/diff 按需返回
    const { live_diff, ...taskRow } = task;
    const taskDto = { ...taskRow, live_diff: null, live_diff_files: live_diff ? parseDiffFileMeta(live_diff) : [] };
    // chain = followup_of 谱系（前置任务追溯）：祖先 → 当前 → 后代，节点为最小导航 DTO
    return {
      task: taskDto,
      messages: tail.reverse(),
      artifacts: repo.listArtifacts(req.server.db, task.id),
      chain: repo.getTaskChain(req.server.db, task),
    };
  });

  /** 按需 diff 详情（T-98，一套接口两态通用）：执行中回 tasks.live_diff 快照全文、
   *  终态回 diff_snapshot 权威成果；web 仅在「变更详情」弹窗打开期间轮询本接口
   *  （与 agent 10s 上行节流对齐，关闭即停）。IDOR：非属主一律 404（not_found 语义）。 */
  app.get<{ Params: { publicId: string } }>('/api/tasks/:publicId/diff', { preHandler: pre }, (req, reply) => {
    const task = repo.getTaskByPublicId(req.server.db, req.params.publicId);
    if (!task || task.user_id !== req.user!.id) return notFound(reply);
    const terminal = isTerminal(task.status as TaskStatus);
    const diff = terminal ? (task.diff_snapshot ?? '') : (task.live_diff ?? '');
    const truncated = terminal ? false : task.live_diff_truncated === 1;
    const updatedAt = terminal ? task.finished_at : task.live_diff_at;
    return { diff, truncated, updated_at: updatedAt ?? null };
  });

  /** 任务编辑：仅待领取（pending）任务可编辑；409 not_editable / 404 not_found·project_not_found */
  app.patch<{ Params: { publicId: string }; Body: unknown }>('/api/tasks/:publicId', { preHandler: pre }, (req, reply) => {
    const parsed = TaskUpdateSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const res = taskService.updateTaskForUser(req.server.db, req.user!.id, req.params.publicId, parsed.data);
    if (!res.ok) {
      return reply
        .code(res.code === 'not_found' || res.code === 'project_not_found' ? 404 : 409)
        .send({ error: res.code });
    }
    // 审计对齐姊妹 update 端点（project_update/agent_update）：任务内容烘入 assign prompt，改动可追溯
    repo.insertAuditLog(req.server.db, {
      actor_id: req.user!.id,
      actor_type: 'user',
      action: 'task_update',
      target: req.params.publicId,
      ip: req.ip,
    });
    return { task: res.task };
  });

  app.post<{ Params: { publicId: string } }>('/api/tasks/:publicId/cancel', { preHandler: pre }, async (req, reply) => {
    const body = CancelTaskRequestSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    const rollback = body.data.rollback === true;
    if (rollback) {
      // §9 取消并回滚：需 agent 能力声明（caps 'upgrade'）——旧 agent 不识别 rollback 标志，
      // UI 隐藏入口 + 服务端拒绝（不产生半态：任务已取消但更改无人回滚）
      const taskRow = repo.getTaskByPublicId(req.server.db, req.params.publicId);
      if (!taskRow || taskRow.user_id !== req.user!.id) return reply.code(404).send({ error: 'not_found' }); // IDOR：404 语义
      const agent = taskRow.agent_id !== null ? repo.getAgentById(req.server.db, taskRow.agent_id) : null;
      if (!agent || !parseCaps(agent.caps_json).includes('upgrade')) return reply.code(409).send({ error: 'rollback_unsupported' });
    }
    const res = taskService.cancelTask(req.server.db, req.params.publicId, req.user!.id);
    if (!res.ok) return reply.code(res.code === 'not_found' ? 404 : 409).send({ error: res.code });
    // T-γ 固定事件（cancelled，hub 侧）：取消收尾进度消息 → 属主实时下行（REST 路径）
    if (res.progress) {
      wsHub.pushUser(req.user!.id, { type: 'chat.event', session_id: res.progress.chat_session_id, message: toChatMessageDTO(res.progress) });
    }
    // T-δ 终态取消 pending 注入 → 属主实时下行（待注入徽章 → 已丢弃）
    for (const m of res.droppedInjects) {
      wsHub.pushUser(req.user!.id, { type: 'chat.event', session_id: m.chat_session_id, message: toChatMessageDTO(m) });
    }
    if (res.agent_id && wsHub.agentConnected(res.agent_id)) {
      // rollback：必发帧（waiting_confirm 无 executor 但工作区有更改，agent 需执行回滚）；
      // 普通取消：仅 wasRunning 发帧（既有语义——中断 executor）
      if (rollback || res.wasRunning) {
        wsHub.agentSend(res.agent_id, { type: 'cancel', task_id: req.params.publicId, ...(rollback ? { rollback: true } : {}) });
      }
    }
    if (rollback) {
      // §7.3 审计：取消并回滚为人工决断操作（actor=user；回滚结果经任务线程事件浮出）
      repo.insertAuditLog(req.server.db, {
        actor_id: req.user!.id,
        actor_type: 'user',
        action: 'task_cancel_rollback',
        target: req.params.publicId,
        ip: req.ip,
      });
    }
    return { wasRunning: res.wasRunning, rollback };
  });

  app.post<{ Params: { publicId: string } }>('/api/tasks/:publicId/requeue', { preHandler: pre }, async (req, reply) => {
    const res = taskService.requeueTask(req.server.db, req.params.publicId, req.user!.id);
    if (!res.ok) return reply.code(res.code === 'not_found' ? 404 : 409).send({ error: res.code });
    const row = repo.getTaskByPublicId(req.server.db, req.params.publicId);
    if (row) wsHub.dispatchProject(row.project_id);
    return { ok: true };
  });

  /** 归档（看板治理）：仅终止态任务可归档；409 not_terminal / already_archived */
  app.post<{ Params: { publicId: string } }>('/api/tasks/:publicId/archive', { preHandler: pre }, (req, reply) => {
    const res = taskService.archiveTask(req.server.db, req.params.publicId, req.user!.id);
    if (!res.ok) return reply.code(res.code === 'not_found' ? 404 : 409).send({ error: res.code });
    return { task: res.task };
  });

  /** 解档（重新放入看板）：清 archived_at，状态保持；409 not_archived */
  app.post<{ Params: { publicId: string } }>('/api/tasks/:publicId/unarchive', { preHandler: pre }, (req, reply) => {
    const res = taskService.unarchiveTask(req.server.db, req.params.publicId, req.user!.id);
    if (!res.ok) return reply.code(res.code === 'not_found' ? 404 : 409).send({ error: res.code });
    return { task: res.task };
  });

  app.post<{ Params: { publicId: string }; Body: unknown }>('/api/tasks/:publicId/followup', { preHandler: pre }, async (req, reply) => {
    const src = repo.getTaskByPublicId(req.server.db, req.params.publicId);
    if (!src || src.user_id !== req.user!.id) return notFound(reply);
    const body = z.object({ title: z.string().max(500).optional(), description: z.string().max(TEXT_MAX).optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    const res = taskService.createTaskForUser(req.server.db, req.user!.id, {
      project_id: src.project_id,
      title: body.data.title ?? `接续 ${src.public_id}`,
      description: body.data.description ?? null,
      followup_of: src.public_id,
    });
    if (!res.ok) return reply.code(400).send({ error: res.code });
    return reply.code(201).send({ task: res.task });
  });

  app.post<{ Params: { publicId: string }; Body: unknown }>('/api/tasks/:publicId/messages', { preHandler: pre }, async (req, reply) => {
    const parsed = MessageReplySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const db = req.server.db;
    const task = repo.getTaskByPublicId(db, req.params.publicId);
    if (!task || task.user_id !== req.user!.id) return notFound(reply);
    if (isTerminal(task.status as TaskStatus)) return reply.code(409).send({ error: 'terminal_state' }); // 终止态守卫（PRD F3）
    if (task.status === 'waiting_confirm') {
      const q = db
        .prepare("SELECT id, meta_json FROM messages WHERE task_id = ? AND kind = 'question' ORDER BY id DESC LIMIT 5")
        .all(task.id) as Array<{ id: number; meta_json: string | null }>;
      const unanswered = q.find((m) => !m.meta_json || !(JSON.parse(m.meta_json) as { answered?: boolean }).answered);
      if (unanswered) {
        const res = taskService.answerQuestion(db, task.public_id, req.user!.id, unanswered.id, parsed.data.option ?? parsed.data.content);
        if (res.ok) {
          wsHub.pushUser(task.user_id, { type: 'task.status', task_id: task.public_id, status: 'running' });
          if (task.agent_id) {
            wsHub.agentSend(task.agent_id, { type: 'answer', task_id: task.public_id, message_id: unanswered.id, option: parsed.data.option ?? parsed.data.content });
          }
          return { answered: true };
        }
        return reply.code(409).send({ error: res.code });
      }
    }
    const message = repo.insertMessage(db, {
      task_id: task.id,
      author_type: 'user',
      author_id: req.user!.id,
      kind: 'comment',
      content: parsed.data.content,
      options: null,
      meta: null,
    });
    wsHub.pushUser(task.user_id, { type: 'task.message', task_id: task.public_id, message });
    return reply.code(201).send({ message });
  });

  app.get<{ Params: { publicId: string }; Querystring: { after?: string; limit?: string } }>('/api/tasks/:publicId/messages', { preHandler: pre }, (req, reply) => {
    const task = repo.getTaskByPublicId(req.server.db, req.params.publicId);
    if (!task || task.user_id !== req.user!.id) return notFound(reply);
    return repo.listMessages(req.server.db, task.id, req.query.after ? Number(req.query.after) : -1, req.query.limit ? Number(req.query.limit) : 50);
  });

  app.get<{ Params: { publicId: string }; Querystring: { after_seq?: string } }>('/api/tasks/:publicId/events', { preHandler: pre }, (req, reply) => {
    const task = repo.getTaskByPublicId(req.server.db, req.params.publicId);
    if (!task || task.user_id !== req.user!.id) return notFound(reply);
    return { events: taskService.listEventsAfter(req.server.db, task.public_id, req.query.after_seq ? Number(req.query.after_seq) : -1) };
  });

  /* ---------- notifications（系统通知中心；IDOR：非属主一律 404） ---------- */

  /** 通知列表（新→旧）+ 未读数；LEFT JOIN tasks 附带导航字段（task_public_id/task_title） */
  app.get('/api/notifications', { preHandler: pre }, (req) => {
    const parsed = NotificationListQuery.safeParse(req.query);
    const limit = parsed.success ? (parsed.data.limit ?? NOTIFICATIONS_DEFAULT_LIMIT) : NOTIFICATIONS_DEFAULT_LIMIT;
    const db = req.server.db;
    return {
      notifications: repo.listNotifications(db, req.user!.id, limit),
      unread_count: repo.countUnreadNotifications(db, req.user!.id),
    };
  });

  /** 全部已读（幂等；updated=本次置读条数） */
  app.post('/api/notifications/read-all', { preHandler: pre }, (req) => ({
    ok: true,
    updated: repo.markAllNotificationsRead(req.server.db, req.user!.id),
  }));

  /** 单条已读（幂等：已读再按仍 ok）；不存在/非属主/非法 id → 404 not_found */
  app.post<{ Params: { id: string } }>('/api/notifications/:id/read', { preHandler: pre }, (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return notFound(reply);
    if (!repo.markNotificationRead(req.server.db, req.user!.id, id)) return notFound(reply);
    return { ok: true };
  });

  /* ---------- artifacts ---------- */
  app.get<{ Querystring: { task_id?: string } }>('/api/artifacts', { preHandler: pre }, (req, reply) => {
    const task = repo.getTaskByPublicId(req.server.db, req.query.task_id ?? '');
    if (!task || task.user_id !== req.user!.id) return notFound(reply);
    return { artifacts: repo.listArtifacts(req.server.db, task.id) };
  });

  app.get<{ Params: { id: string } }>('/api/artifacts/:id', { preHandler: pre }, async (req, reply) => {
    const row = req.server.db
      .prepare('SELECT * FROM artifacts WHERE id = ? AND user_id = ?')
      .get(Number(req.params.id), req.user!.id) as ArtifactRow | undefined;
    if (!row) return notFound(reply);
    const buf = await readFile(join(req.server.dataDir, row.storage_path));
    const meta = downloadMeta(row);
    applySvgDownloadGuard(reply, row.mime_type);
    return reply
      .header('Content-Type', meta.contentType)
      .header('Content-Disposition', `${meta.disposition}; filename*=UTF-8''${encodeURIComponent(row.filename)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .send(buf);
  });

  /* ---------- 任务创建前预上传图片（用户 JWT + multipart；仅图片魔数，内容寻址去重） ---------- */
  const MAX_PENDING_UPLOADS_PER_USER = 50;

  app.post('/api/uploads', { preHandler: pre }, async (req, reply) => {
    let fileBuf: Buffer | null = null;
    let filename = 'image';
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      if (fileBuf) return reply.code(400).send({ error: 'invalid_request' }); // 单文件端点
      const chunks: Buffer[] = [];
      for await (const chunk of part.file) chunks.push(chunk as Buffer);
      fileBuf = Buffer.concat(chunks);
      filename = part.filename || 'image';
    }
    if (!fileBuf || fileBuf.length === 0) return reply.code(400).send({ error: 'invalid_request' });
    if (fileBuf.length > LIMITS.ATTACHMENT_MAX_BYTES) return reply.code(413).send({ error: 'size_exceeded' });
    const detected = detectMime(fileBuf);
    if (!detected || !detected.mime.startsWith('image/')) return reply.code(400).send({ error: 'not_image' });
    const userId = req.user!.id;
    const sha256 = createHash('sha256').update(fileBuf).digest('hex');
    const existing = req.server.db.prepare('SELECT * FROM uploads WHERE user_id = ? AND sha256 = ?').get(userId, sha256) as
      | { id: number; filename: string; mime_type: string; size: number }
      | undefined;
    if (existing) {
      // 同人同内容幂等复用（不回 storage_path/sha256 内部列）
      return reply
        .code(201)
        .send({ upload: { id: existing.id, filename: existing.filename, mime_type: existing.mime_type, size: existing.size }, duplicate: true });
    }
    const pending = (req.server.db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE user_id = ?').get(userId) as { n: number }).n;
    if (pending >= MAX_PENDING_UPLOADS_PER_USER) return reply.code(429).send({ error: 'upload_cap' });
    const storagePath = `uploads/${userId}/${sha256}${detected.ext}`;
    const info = req.server.db
      .prepare('INSERT INTO uploads (user_id, filename, mime_type, size, storage_path, sha256) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, sanitizeFilename(filename), detected.mime, fileBuf.length, storagePath, sha256);
    const target = join(req.server.dataDir, storagePath);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, fileBuf);
    return reply.code(201).send({
      upload: { id: Number(info.lastInsertRowid), filename: sanitizeFilename(filename), mime_type: detected.mime, size: fileBuf.length },
      duplicate: false,
    });
  });

  /** 预上传图片下载（用户 JWT；聊天消息图片缩略图/灯箱显示——前端取 blob 再 objectURL）。
   *  IDOR：非属主/不存在 → 404；建任务转写后 uploads 行已删除 → 同样 404（web 侧占位回落） */
  app.get<{ Params: { id: string } }>('/api/uploads/:id', { preHandler: pre }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return notFound(reply);
    const row = req.server.db.prepare('SELECT * FROM uploads WHERE id = ? AND user_id = ?').get(id, req.user!.id) as UploadRow | undefined;
    if (!row) return notFound(reply);
    const buf = await readFile(join(req.server.dataDir, row.storage_path));
    // 仅图片魔数入库（POST /api/uploads 校验）→ inline 渲染安全；nosniff 兜底；
    // 会话 svg 转存行（image/svg+xml）加 CSP sandbox 防直接打开执行脚本
    applySvgDownloadGuard(reply, row.mime_type);
    return reply.header('Content-Type', row.mime_type).header('X-Content-Type-Options', 'nosniff').send(buf);
  });

  /** 预上传图片下载（agent key；聊天回合 chat_assign.images → 本地临时目录供 Read 查看）。
   *  归属校验：upload.user_id 须与 agent 属主一致（聊天会话派发给同用户同项目 agent，先例 /api/agent/artifacts） */
  app.get<{ Params: { id: string } }>('/api/agent/uploads/:id', { config: AGENT_RATE_LIMIT_CONFIG }, async (req, reply) => {
    const match = /^Bearer (.+)$/.exec(String(req.headers['x-agent-key'] ?? ''));
    const agent = match ? repo.getAgentByTokenHash(req.server.db, hashAgentToken(match[1])) : null;
    if (!agent) return reply.code(401).send({ error: 'unauthorized' });
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return notFound(reply);
    const row = req.server.db.prepare('SELECT * FROM uploads WHERE id = ? AND user_id = ?').get(id, agent.user_id) as UploadRow | undefined;
    if (!row) return notFound(reply);
    const buf = await readFile(join(req.server.dataDir, row.storage_path));
    applySvgDownloadGuard(reply, row.mime_type);
    return reply.header('Content-Type', row.mime_type).header('X-Content-Type-Options', 'nosniff').send(buf);
  });

  /* ---------- agent 项目合入配置（T-114 worktree 隔离；X-Agent-Key） ----------
   * assign 帧契约冻结（第三方审计钉死键集，tp-reconcile-matrix E3）——项目级合入配置
   * （merge_branch 有效值 = merge_branch ?? base_branch；test_command）经本端点由 Agent
   * 在 worktree 模式（主仓锁被占）时拉取：REST 拉取保新鲜（项目配置可随时经 web 修改，
   * 缓存帧/连接期快照会陈旧），且仅锁占用路径消费（每并发任务一次，开销可忽略）。 */
  app.get('/api/agent/project-config', { config: AGENT_RATE_LIMIT_CONFIG }, (req, reply) => {
    const match = /^Bearer (.+)$/.exec(String(req.headers['x-agent-key'] ?? ''));
    const agent = match ? repo.getAgentByTokenHash(req.server.db, hashAgentToken(match[1])) : null;
    if (!agent) return reply.code(401).send({ error: 'unauthorized' });
    const project = repo.getProject(req.server.db, agent.project_id, agent.user_id);
    if (!project) return notFound(reply);
    // T-131 远程地址清单随项目合入配置下发（agent 侧 clone 回退序 + 弱校验 remote 匹配源）
    return {
      merge_branch: project.merge_branch ?? project.base_branch,
      test_command: project.test_command,
      remotes: parseStringArrayJson(project.remotes_json),
    };
  });

  /** T-131 Agent 本地仓库路径自报（X-Agent-Key；REST 通道——hello/assign WS 帧键集被 tp 审计钉死不动）：
   *  写 repo_path_self + 弱校验警告（repo_path_warnings）。弱校验语义在 agent 侧完成
   *  （目录存在/git 仓库/remote 与清单匹配，警告不阻断）；hub 侧仅字符串级 schema 校验落库。
   *  覆盖优先级在派发解析链体现：Web 覆盖 agents.repo_path ?? 自报 repo_path_self ?? project.repo_path。 */
  app.post('/api/agent/repo-path', { config: AGENT_RATE_LIMIT_CONFIG }, async (req, reply) => {
    const match = /^Bearer (.+)$/.exec(String(req.headers['x-agent-key'] ?? ''));
    const agent = match ? repo.getAgentByTokenHash(req.server.db, hashAgentToken(match[1])) : null;
    if (!agent) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = AgentRepoPathReportSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    req.server.db
      .prepare('UPDATE agents SET repo_path_self = ?, repo_path_warnings = ? WHERE id = ?')
      .run(parsed.data.repo_path, JSON.stringify(parsed.data.warnings ?? []), agent.id);
    // T-131 自报落库后补触发派发（同覆盖分支：拒派任务的再触发源）
    wsHub.dispatchForAgent(agent.id);
    return { ok: true };
  });

  /* ---------- agent 产物上传（X-Agent-Key + multipart） ---------- */
  app.post('/api/agent/artifacts', { config: AGENT_RATE_LIMIT_CONFIG }, async (req, reply) => {
    const match = /^Bearer (.+)$/.exec(String(req.headers['x-agent-key'] ?? ''));
    const agent = match ? repo.getAgentByTokenHash(req.server.db, hashAgentToken(match[1])) : null;
    if (!agent) return reply.code(401).send({ error: 'unauthorized' });
    let fileBuf: Buffer | null = null;
    let filename = 'artifact';
    let declaredMime: string | undefined;
    const fields: Record<string, string> = {};
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const chunks: Buffer[] = [];
        for await (const chunk of part.file) chunks.push(chunk as Buffer);
        fileBuf = Buffer.concat(chunks);
        filename = part.filename;
        declaredMime = part.mimetype;
      } else {
        fields[String(part.fieldname)] = String(part.value);
      }
    }
    if (!fileBuf) return reply.code(400).send({ error: 'invalid_request' });
    if (fileBuf.length > LIMITS.ATTACHMENT_MAX_BYTES) return reply.code(413).send({ error: 'size_exceeded' });
    const taskId = fields.task_id ?? '';
    const kind = fields.kind ?? 'other';
    const title = fields.title ?? null;
    const task = repo.getTaskByPublicId(req.server.db, taskId);
    if (!task || task.user_id !== agent.user_id || task.agent_id !== agent.id) return reply.code(403).send({ error: 'forbidden' });
    const res = uploadArtifact(req.server.db, { task_public_id: taskId, user_id: agent.user_id, filename, kind, buf: fileBuf, declaredMime });
    if (!res.ok) return reply.code(res.code === 'quota_exceeded' ? 429 : 400).send({ error: res.code });
    wsHub.pushUser(agent.user_id, { type: 'task.artifact', task_id: taskId, artifact: res.artifact });
    const target = join(req.server.dataDir, res.artifact.storage_path);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, fileBuf);
    if (title) req.server.db.prepare('UPDATE artifacts SET title = ? WHERE id = ?').run(title, res.artifact.id);
    return reply.code(201).send({ artifact: res.artifact, duplicate: res.duplicate ?? false });
  });

  /* ---------- agent 产物下载（X-Agent-Key；仅本 agent 被派任务名下产物——任务图片下发链路） ---------- */
  app.get<{ Params: { id: string } }>('/api/agent/artifacts/:id', { config: AGENT_RATE_LIMIT_CONFIG }, async (req, reply) => {
    const match = /^Bearer (.+)$/.exec(String(req.headers['x-agent-key'] ?? ''));
    const agent = match ? repo.getAgentByTokenHash(req.server.db, hashAgentToken(match[1])) : null;
    if (!agent) return reply.code(401).send({ error: 'unauthorized' });
    const row = req.server.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(Number(req.params.id)) as ArtifactRow | undefined;
    if (!row) return notFound(reply);
    const task = repo.getTask(req.server.db, row.task_id, agent.user_id);
    if (!task || task.agent_id !== agent.id) return reply.code(403).send({ error: 'forbidden' });
    const buf = await readFile(join(req.server.dataDir, row.storage_path));
    applySvgDownloadGuard(reply, row.mime_type);
    return reply.header('Content-Type', row.mime_type).header('X-Content-Type-Options', 'nosniff').send(buf);
  });

  /* ---------- schedules ---------- */
  app.get('/api/schedules', { preHandler: pre }, (req) => ({ schedules: repo.listSchedules(req.server.db, req.user!.id) }));

  app.post('/api/schedules', { preHandler: pre }, async (req, reply) => {
    const parsed = ScheduleRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    if (!repo.getProject(req.server.db, parsed.data.project_id, req.user!.id)) return notFound(reply);
    if (parsed.data.agent_id !== undefined && parsed.data.agent_id !== null) {
      const agent = repo.getAgentById(req.server.db, parsed.data.agent_id);
      if (!agent || agent.user_id !== req.user!.id) return notFound(reply);
    }
    if (!cronValid(parsed.data.cron)) return reply.code(400).send({ error: 'invalid_cron' });
    if (!cronMinIntervalOk(parsed.data.cron)) return reply.code(400).send({ error: 'cron_min_interval' });
    if (repo.listSchedules(req.server.db, req.user!.id).length >= SCHEDULE_PER_USER_CAP) return reply.code(429).send({ error: 'schedule_cap' });
    const s = repo.createSchedule(req.server.db, { user_id: req.user!.id, ...parsed.data, agent_id: parsed.data.agent_id ?? null, enabled: 1 } as CreateScheduleInput);
    return reply.code(201).send({ schedule: s });
  });

  app.put<{ Params: { id: string } }>('/api/schedules/:id', { preHandler: pre }, async (req, reply) => {
    const db = req.server.db;
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM schedules WHERE id = ? AND user_id = ?').get(id, req.user!.id) as ScheduleRow | undefined;
    if (!existing) return notFound(reply);
    const parsed = ScheduleRequestSchema.partial().extend({ enabled: z.boolean().optional() }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    if (parsed.data.cron && !cronValid(parsed.data.cron)) return reply.code(400).send({ error: 'invalid_cron' });
    if (parsed.data.cron && !cronMinIntervalOk(parsed.data.cron)) return reply.code(400).send({ error: 'cron_min_interval' });
    // IDOR 总规则覆盖 PUT body 引用
    if (parsed.data.project_id !== undefined && !repo.getProject(db, parsed.data.project_id, req.user!.id)) return notFound(reply);
    if (parsed.data.agent_id !== undefined && parsed.data.agent_id !== null) {
      const ag = repo.getAgentById(db, parsed.data.agent_id);
      if (!ag || ag.user_id !== req.user!.id) return notFound(reply);
    }
    db.prepare(
      'UPDATE schedules SET name = ?, cron = ?, timezone = ?, prompt_template = ?, project_id = ?, agent_id = ?, enabled = ? WHERE id = ?',
    ).run(
      parsed.data.name ?? existing.name,
      parsed.data.cron ?? existing.cron,
      parsed.data.timezone ?? existing.timezone,
      parsed.data.prompt_template ?? existing.prompt_template,
      parsed.data.project_id ?? existing.project_id,
      parsed.data.agent_id === undefined ? existing.agent_id : parsed.data.agent_id,
      parsed.data.enabled === undefined ? existing.enabled : parsed.data.enabled ? 1 : 0,
      id,
    );
    return { schedule: db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) };
  });

  app.delete<{ Params: { id: string } }>('/api/schedules/:id', { preHandler: pre }, (req, reply) => {
    const info = req.server.db.prepare('DELETE FROM schedules WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user!.id);
    if (info.changes === 0) return notFound(reply);
    return reply.code(204).send();
  });

  /* ---------- 健康检查（Docker HEALTHCHECK） ---------- */
  app.get('/api/health', async () => ({ status: 'ok', ts: Date.now() }));

  /* ---------- 微信小程序契约（B8）：code2session 可注入桩；bind 须已认证 JWT ---------- */
  const pendingBinds = new Map<string, { openid: string; expires: number }>();
  app.post<{ Body: unknown }>('/api/auth/wechat', async (req, reply) => {
    const parsed = z.object({ code: z.string().min(1).max(512) }).strict().safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const url = process.env.WECHAT_CODE2SESSION_URL;
    if (!url) return reply.code(501).send({ error: 'not_implemented' });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: parsed.data.code }),
    });
    const body = (await res.json()) as { openid?: string };
    if (!body.openid) return reply.code(502).send({ error: 'code2session_failed' });
    const db = req.server.db;
    const binding = repo.getWechatBindingByOpenid(db, body.openid);
    if (binding) {
      const user = repo.getUserById(db, binding.user_id);
      if (!user || user.status !== 'active') return reply.code(403).send({ error: 'account_disabled' });
      const token = await signSession(req.server.jwtSecret as string, { id: user.id, role: user.role, tv: user.token_version });
      return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role } };
    }
    const ticket = `wxb_${randomBytes(16).toString('base64url')}`;
    pendingBinds.set(ticket, { openid: body.openid, expires: Date.now() + 5 * 60_000 });
    return reply.code(409).send({ need_bind: true, bind_ticket: ticket });
  });
  app.post<{ Body: unknown }>('/api/auth/wechat/bind', { preHandler: pre }, async (req, reply) => {
    const parsed = z.object({ bind_ticket: z.string().min(1).max(200) }).strict().safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const entry = pendingBinds.get(parsed.data.bind_ticket);
    if (!entry || entry.expires < Date.now()) return reply.code(401).send({ error: 'invalid_bind_ticket' });
    pendingBinds.delete(parsed.data.bind_ticket); // 单次-use
    const db = req.server.db;
    repo.insertWechatBinding(db, { user_id: req.user!.id, openid: entry.openid });
    repo.insertAuditLog(db, { actor_id: req.user!.id, actor_type: 'user', action: 'wechat_bind', target: entry.openid, ip: req.ip });
    return reply.code(201).send({ ok: true });
  });
}

export type { ScheduleRow };