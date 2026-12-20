import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CLOSE_CODES, RegisterRequestSchema, LoginRequestSchema } from '@taskrelay/shared';
import type Database from 'better-sqlite3';
import {
  createUser,
  getUserByEmail,
  getUserById,
  listUsers,
  bumpTokenVersion,
  insertAuditLog,
  listAuditLogs,
} from '../db/repositories.js';
import { hashPassword, verifyPassword } from './password.js';
import { signSession } from './tokens.js';
import { authenticateBearer, requireAdmin } from './middleware.js';
import { wsHub } from '../ws/gateway.js';
import type { UserRow } from '../db/types.js';

const preHandlerUser = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
  await authenticateBearer(req, reply);
};

const INVALID_CREDENTIALS = 'invalid credentials';
const EMAIL_WINDOW_MS = 60_000;
const EMAIL_MAX_ATTEMPTS = 5;

/** 邮箱维度限速桶（挂在 app 实例上，测试隔离） */
export interface EmailBuckets {
  (email: string, now?: number): boolean;
}

function makeEmailBuckets(): EmailBuckets {
  const buckets = new Map<string, number[]>();
  return (email, now = Date.now()) => {
    const hits = (buckets.get(email) ?? []).filter((t) => now - t < EMAIL_WINDOW_MS);
    if (hits.length >= EMAIL_MAX_ATTEMPTS) {
      buckets.set(email, hits);
      return false;
    }
    hits.push(now);
    buckets.set(email, hits);
    return true;
  };
}

function audit(req: FastifyRequest, action: string, target: string | null = null): void {
  insertAuditLog(req.server.db as Database.Database, {
    actor_id: req.user?.id ?? null,
    actor_type: req.user ? 'user' : 'anonymous',
    action,
    target,
    ip: req.ip,
  });
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.decorate('emailBuckets', makeEmailBuckets());

  app.post<{ Body: unknown }>(
    '/api/auth/register',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const parsed = RegisterRequestSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
      const db = req.server.db as Database.Database;
      if (getUserByEmail(db, parsed.data.email)) return reply.code(409).send({ error: 'email_registered' });
      // 引导规则：库中不存在任何 admin 时，本次注册提升为 admin+active
      // （覆盖首部署与存量卷仅有 pending 用户两种场景——否则无人可审批，系统不可用）
      const adminCount = (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as { n: number }).n;
      const bootstrap = adminCount === 0;
      const user = createUser(db, {
        email: parsed.data.email,
        password_hash: hashPassword(parsed.data.password),
        name: parsed.data.name,
        role: bootstrap ? 'admin' : 'user',
        status: bootstrap ? 'active' : 'pending',
      });
      // register 无会话态：审计 actor 显式记新建用户
      insertAuditLog(db, { actor_id: user.id, actor_type: 'user', action: 'register', target: String(user.id), ip: req.ip });
      return reply.code(201).send({ user: { id: user.id, email: user.email, name: user.name, role: user.role, status: user.status } });
    },
  );

  app.post<{ Body: unknown }>('/api/auth/login', async (req, reply) => {
    const parsed = LoginRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const buckets = (req.server as unknown as { emailBuckets: EmailBuckets }).emailBuckets;
    if (!buckets(parsed.data.email)) return reply.code(429).send({ error: 'rate_limited' });
    const db = req.server.db as Database.Database;
    const user = getUserByEmail(db, parsed.data.email);
    if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
      return reply.code(401).send({ error: INVALID_CREDENTIALS }); // 统一文案防枚举
    }
    if (user.status === 'pending') return reply.code(403).send({ error: 'awaiting_approval' });
    if (user.status === 'disabled') return reply.code(403).send({ error: 'account_disabled' });
    req.user = user;
    audit(req, 'login', String(user.id));
    const token = await signSession(req.server.jwtSecret as string, { id: user.id, role: user.role, tv: user.token_version });
    return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  });

  app.get('/api/auth/me', { preHandler: preHandlerUser }, async (req) => ({
    user: { id: req.user!.id, email: req.user!.email, name: req.user!.name, role: req.user!.role },
  }));

  app.post('/api/auth/logout', { preHandler: preHandlerUser }, async (req, reply) => {
    bumpTokenVersion(req.server.db as Database.Database, req.user!.id);
    wsHub.invalidateUser(req.user!.id, CLOSE_CODES.AUTH_INVALID);
    audit(req, 'logout');
    return reply.code(204).send();
  });

  app.post<{ Body: { old_password: string; new_password: string } }>(
    '/api/auth/password',
    { preHandler: preHandlerUser },
    async (req, reply) => {
      const db = req.server.db as Database.Database;
      const user = req.user!;
      if (!verifyPassword(req.body?.old_password ?? '', user.password_hash)) {
        return reply.code(403).send({ error: 'invalid_credentials' });
      }
      if (typeof req.body?.new_password !== 'string' || req.body.new_password.length < 10 || req.body.new_password.length > 128) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(req.body.new_password), user.id);
      bumpTokenVersion(db, user.id);
      wsHub.invalidateUser(user.id, CLOSE_CODES.AUTH_INVALID);
      audit(req, 'password_change');
      return reply.code(204).send();
    },
  );

  /* ---------- admin 端点 ---------- */

  app.get('/api/users', { preHandler: preHandlerUser }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    // 仅暴露审批流所需字段，password_hash/token_version 不出网
    const users = listUsers(req.server.db as Database.Database).map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      status: u.status,
    }));
    return { users };
  });

  app.post<{ Params: { id: string }; Body: { status: 'active' | 'disabled' } }>(
    '/api/users/:id/approve',
    { preHandler: preHandlerUser },
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const db = req.server.db as Database.Database;
      const target = Number(req.params.id);
      if (!Number.isInteger(target) || target <= 0) return reply.code(400).send({ error: 'invalid_request' });
      if (req.body?.status !== 'active' && req.body?.status !== 'disabled') return reply.code(400).send({ error: 'invalid_request' });
      const user = getUserById(db, target);
      if (!user) return reply.code(404).send({ error: 'not_found' });
      db.prepare('UPDATE users SET status = ? WHERE id = ?').run(req.body.status, target);
      if (req.body.status === 'disabled') {
        bumpTokenVersion(db, target);
        wsHub.invalidateUser(target, CLOSE_CODES.AUTH_INVALID);
      }
      audit(req, 'user_approve', String(target));
      return { user: { id: target, status: req.body.status } };
    },
  );

  app.post<{ Params: { id: string }; Body: { role: 'admin' | 'user' } }>(
    '/api/users/:id/role',
    { preHandler: preHandlerUser },
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const db = req.server.db as Database.Database;
      const target = Number(req.params.id);
      if (req.body?.role !== 'admin' && req.body?.role !== 'user') return reply.code(400).send({ error: 'invalid_request' });
      const user = getUserById(db, target);
      if (!user) return reply.code(404).send({ error: 'not_found' });
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(req.body.role, target);
      audit(req, 'user_role', String(target));
      return { user: { id: target, role: req.body.role } };
    },
  );

  app.post<{ Params: { id: string }; Body: { password: string } }>(
    '/api/users/:id/reset-password',
    { preHandler: preHandlerUser },
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const db = req.server.db as Database.Database;
      const target = Number(req.params.id);
      const user = getUserById(db, target);
      if (!user) return reply.code(404).send({ error: 'not_found' });
      if (typeof req.body?.password !== 'string' || req.body.password.length < 10 || req.body.password.length > 128) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(req.body.password), target);
      bumpTokenVersion(db, target);
      audit(req, 'user_reset_password', String(target));
      return reply.code(204).send();
    },
  );

  app.get<{ Querystring: { actor?: string; limit?: string } }>('/api/audit-logs', { preHandler: preHandlerUser }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const actorId = req.query.actor ? Number(req.query.actor) : undefined;
    return { logs: listAuditLogs(req.server.db as Database.Database, { actorId, limit: req.query.limit ? Number(req.query.limit) : undefined }) };
  });
}

export type { UserRow };