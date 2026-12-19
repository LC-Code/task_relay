import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import type Database from 'better-sqlite3';
import { authRoutes, type EmailBuckets } from './auth/routes.js';
import { wsGateway, type GatewayOptions } from './ws/gateway.js';
import type { UserRow } from './db/types.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: UserRow;
  }
  interface FastifyInstance {
    db: Database.Database;
    jwtSecret: string;
    emailBuckets: EmailBuckets;
  }
}

export interface AppOptions {
  db: Database.Database;
  jwtSecret: string;
  corsOrigins?: string[];
  gateway?: GatewayOptions;
  logger?: FastifyBaseLogger | false;
}

/**
 * Hub Fastify 实例装配：CORS 白名单 + 全局限速 + 统一错误 envelope（生产不回显堆栈/SQL）。
 * 路由挂载顺序：auth → （后续 phase：tasks/agents/projects/schedules/artifacts/ws）。
 */
export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false });

  await app.register(cors, { origin: opts.corsOrigins ?? false });
  await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });

  app.decorate('db', opts.db);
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
  await app.register((instance) => wsGateway(instance, opts.gateway ?? {}));

  return app;
}