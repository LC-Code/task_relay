import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { LIMITS } from '@taskrelay/shared';

export interface SessionClaims {
  id: number;
  role: 'admin' | 'user';
  /** token_version：登出/改密/禁用 +1，旧 token 立即失效（security H3） */
  tv: number;
}

export async function signSession(secret: string, claims: SessionClaims, ttlS: number = LIMITS.JWT_TTL_S): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ role: claims.role, tv: claims.tv })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(String(claims.id))
    .setIssuedAt()
    // jose 的 number 入参 = 绝对 Unix 秒（非时长）
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlS)
    .sign(key);
}

export async function verifySession(secret: string, token: string): Promise<SessionClaims> {
  const key = new TextEncoder().encode(secret);
  const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'] });
  const id = Number(payload.sub);
  if (!Number.isInteger(id) || id <= 0) throw new Error('invalid session claims');
  return { id, role: payload.role as 'admin' | 'user', tv: Number(payload.tv) };
}

/** Agent token 哈希（sha256 小写 hex，入库仅存哈希） */
export function hashAgentToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** tr_ + 16 字节（128bit）base64url；mask 保留首尾 4 字符 */
export function generateAgentToken(): { token: string; hash: string; mask: string } {
  const token = `tr_${randomBytes(16).toString('base64url')}`;
  const body = token.slice(3);
  const mask = `tr_${body.slice(0, 4)}••••${body.slice(-4)}`;
  return { token, hash: hashAgentToken(token), mask };
}