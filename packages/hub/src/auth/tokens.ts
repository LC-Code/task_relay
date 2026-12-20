import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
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

/** Agent token 哈希（sha256 小写 hex，认证校验用） */
export function hashAgentToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 加密落库密钥：SHA-256(HUB_JWT_SECRET) → AES-256-GCM key（密钥与 DB 同机，威胁模型见 README 安全节） */
function dataKey(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

/** AES-256-GCM 加密 Agent Key 明文（格式 iv.ct.tag，base64 段分隔） */
export function encryptAgentToken(secret: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dataKey(secret), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${ct.toString('base64')}.${cipher.getAuthTag().toString('base64')}`;
}

/** 解密落库 Key；格式错误/完整性校验失败 → null */
export function decryptAgentToken(secret: string, stored: string): string | null {
  const [iv, ct, tag] = stored.split('.');
  if (!iv || !ct || !tag) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', dataKey(secret), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** tr_ + 16 字节（128bit）base64url；mask 保留首尾 4 字符 */
export function generateAgentToken(): { token: string; hash: string; mask: string } {
  const token = `tr_${randomBytes(16).toString('base64url')}`;
  const body = token.slice(3);
  const mask = `tr_${body.slice(0, 4)}••••${body.slice(-4)}`;
  return { token, hash: hashAgentToken(token), mask };
}