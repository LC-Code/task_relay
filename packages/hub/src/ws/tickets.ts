import { randomBytes } from 'node:crypto';

interface TicketEntry {
  userId: number;
  expiresAt: number;
  used: boolean;
}

/**
 * WS 一次性 ticket 存储（security M2）：同步单线程内 consume 即标记 used，原子单次；
 * 多实例部署须换 DB 存储（architecture §6 已声明单 Hub 实例约束）。
 */
export class TicketStore {
  private tickets = new Map<string, TicketEntry>();

  issue(userId: number, ttlS = 30): string {
    const ticket = `wst_${randomBytes(24).toString('base64url')}`;
    this.tickets.set(ticket, { userId, expiresAt: Date.now() + ttlS * 1000, used: false });
    return ticket;
  }

  consume(ticket: string, now = Date.now()): { userId: number } | null {
    const entry = this.tickets.get(ticket);
    if (!entry || entry.used || entry.expiresAt < now) return null;
    entry.used = true;
    return { userId: entry.userId };
  }

  closeExpired(now = Date.now()): void {
    for (const [key, entry] of this.tickets) {
      if (entry.expiresAt < now || entry.used) this.tickets.delete(key);
    }
  }

  size(): number {
    return this.tickets.size;
  }
}