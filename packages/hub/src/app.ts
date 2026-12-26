import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import compress from '@fastify/compress';
import type Database from 'better-sqlite3';
import { authRoutes, type EmailBuckets } from './auth/routes.js';
import { verifySession } from './auth/tokens.js';
import { wsGateway, wsHub, type GatewayOptions } from './ws/gateway.js';
import { restRoutes } from './routes/rest.js';
import { chatRoutes } from './routes/chat-routes.js';
import { statsRoutes } from './routes/stats-routes.js';
import { installRoutes } from './install/routes.js';
import { Scheduler } from './scheduler/index.js';
import * as taskService from './services/task-service.js';
import type { ScheduleRow } from './db/types.js';
import type { UserRow } from './db/types.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: UserRow;
  }
  interface FastifyInstance {
    db: Database.Database;
    dataDir: string;
    jwtSecret: string;
    emailBuckets: EmailBuckets;
  }
}

export interface AppOptions {
  db: Database.Database;
  jwtSecret: string;
  corsOrigins?: string[];
  gateway?: GatewayOptions;
  dataDir?: string;
  /** waiting_confirm 等待提醒阈值毫秒（T-102；缺省 24h，env HUB_WAITING_REMIND_S 秒）——透传 gateway */
  waitingRemindMs?: number;
  logger?: FastifyBaseLogger | false;
}

/** T-121 限速配额（全局 1 分钟窗；/api/agent/* 与 auth 严格限速走路由级覆盖不受此值影响） */
export const USER_RATE_LIMIT_MAX = 600;
export const ANON_RATE_LIMIT_MAX = 120;

/**
 * Hub Fastify 实例装配：CORS 白名单 + 全局限速 + 统一错误 envelope（生产不回显堆栈/SQL）。
 * 路由挂载顺序：auth → （后续 phase：tasks/agents/projects/schedules/artifacts/ws）。
 */
/** T-113 审查修复：trustProxy 只信回跳代理（生产 allinone = Caddy→hub 同容器 loopback）。
 *  trust-all 下 proxy-addr 取 XFF **最左**条目，而 Caddy 对客户端自带 XFF 是追加而非覆盖——
 *  最左值公网客户端可伪造 → 全部 IP 限速（含登录暴破防护）可绕过、限速桶表无界增长。
 *  回跳谓词下 req.ip = 自右剥可信跳后首个不可信地址 = 代理所见真实客户端 IP，伪造值被忽略。 */
function isLoopbackProxyHop(addr: string): boolean {
  const normalized = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return normalized === '::1' || normalized.startsWith('127.');
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  // T-113：trustProxy（回跳谓词）——生产 Caddy 反代下 req.ip 取真实客户端（X-Forwarded-For），
  // 限速按真实 IP 分桶（此前全流量共用反代单桶，并发任务拉附件极易撞线）；
  // 直连部署（无 XFF）回落 socket IP，语义不变
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: isLoopbackProxyHop });

  await app.register(cors, { origin: opts.corsOrigins ?? false });
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024 } });
  // T-121 认证感知限速：桶键按身份分维度——持有效 JWT（Bearer session token）→ u:<user_id>
  // 桶放宽 600/分（浏览器正常流量 >120/分，此前按 IP 全局 120 配额被自己流量打穿，基础请求
  // 都被 429）；无/坏 token → ip:<req.ip> 桶维持 120/分，匿名防攻击语义完整保留（攻击者
  // 无有效 token，仍被 IP 限速）。keyGenerator 里 verifySession 为纯 jose 验签（无 DB 查询）；
  // 坏 token 验签失败落 IP 桶，由路由级认证链 401，限速计数照常（先限速后认证）。
  // /api/agent/*（rest.ts AGENT_RATE_LIMIT 600/分）与登录严格限速（auth/routes.ts 5/分）
  // 走路由级 config 覆盖：独立 store 桶互不干扰、继承本 keyGenerator——agent tr_ token 非
  // JWT 验签失败落 ip 桶，与原按 req.ip 分桶语义一致。
  await app.register(rateLimit, {
    timeWindow: '1 minute',
    keyGenerator: async (req) => {
      const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      if (match) {
        try {
          const claims = await verifySession(req.server.jwtSecret as string, match[1]);
          return `u:${claims.id}`;
        } catch {
          /* 坏 token 落 IP 桶 */
        }
      }
      return `ip:${req.ip}`;
    },
    max: (_req, key) => (key.startsWith('u:') ? USER_RATE_LIMIT_MAX : ANON_RATE_LIMIT_MAX),
  });
  // T-90 gzip 压缩：hub 进程内压缩覆盖全部部署形态（生产 Caddy 边缘配置不在仓库，
  // 只改 nginx 容器 gzip 到不了浏览器）；threshold 1KB 以下小响应不压（省 CPU）
  await app.register(compress, { threshold: 1024 });

  app.decorate('db', opts.db);
  app.decorate('dataDir', opts.dataDir ?? process.env.HUB_DATA_DIR ?? './data');
  app.decorate('jwtSecret', opts.jwtSecret);
  app.decorateRequest('user', undefined);

  app.setErrorHandler((err, _req, reply) => {
    const e = err as { statusCode?: number; message?: string };
    const raw = e.statusCode;
    const code = raw !== undefined && raw >= 400 && raw < 500 ? raw : 500;
    if (code < 500) {
      void reply.code(code).send({ error: e.message || 'bad_request' });
    } else {
      // 生产 envelope：不泄露堆栈/SQL（security M7）
      app.log.error({ err }, 'unhandled error');
      void reply.code(500).send({ error: 'internal_error' });
    }
  });

  await app.register(authRoutes);
  await app.register((instance) => wsGateway(instance, { waitingRemindMs: opts.waitingRemindMs, ...(opts.gateway ?? {}) }));
  await app.register(restRoutes);
  await app.register(chatRoutes);
  await app.register(statsRoutes);
  await app.register(installRoutes);

  // 调度器接线：tick → 建任务 → 若绑定 Agent 在线则派发
  const scheduler = new Scheduler(opts.db, (scheduleId) => {
    const s = opts.db.prepare('SELECT * FROM schedules WHERE id = ? AND enabled = 1').get(scheduleId) as ScheduleRow | undefined;
    if (!s) return;
    const res = taskService.createTaskForUser(opts.db, s.user_id, {
      project_id: s.project_id,
      title: `[sched] ${s.name}`,
      description: s.prompt_template,
    });
    if (res.ok) {
      wsHub.pushUser(s.user_id, { type: 'schedule.fired', schedule_id: s.id, task_id: res.task.public_id });
      if (s.agent_id) wsHub.dispatchForAgent(s.agent_id);
    }
  });
  scheduler.start();
  app.addHook('onClose', () => scheduler.stop());

  return app;
}