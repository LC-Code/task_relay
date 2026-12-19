import type { FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { getUserById } from '../db/repositories.js';
import { verifySession } from './tokens.js';
import type { UserRow } from '../db/types.js';

/** Bearer 解析 + JWT 校验 + token_version/状态校验（REST 与 WS ticket 通道共用） */
export async function authenticateBearer(req: FastifyRequest, reply: FastifyReply): Promise<UserRow | null> {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer (.+)$/.exec(header);
  if (!match) {
    await reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  try {
    const claims = await verifySession(req.server.jwtSecret as string, match[1]);
    const user = getUserById(req.server.db as Database.Database, claims.id);
    if (!user || user.status !== 'active' || user.token_version !== claims.tv) {
      await reply.code(401).send({ error: 'unauthorized' });
      return null;
    }
    req.user = user;
    return user;
  } catch {
    await reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
}

export function requireAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.user?.role !== 'admin') {
    void reply.code(403).send({ error: 'forbidden' });
    return false;
  }
  return true;
}