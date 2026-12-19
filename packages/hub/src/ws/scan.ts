import type Database from 'better-sqlite3';
import { LIMITS } from '@taskrelay/shared';
import { updateTaskStatus } from '../db/repositories.js';

export interface WatchdogPush {
  (userId: number, event: Record<string, unknown>): void;
}

export interface WatchdogOptions {
  offlineAfterMs?: number;
  graceMs?: number;
}

/**
 * 看门狗扫描（client-connection §1.3）：纯逻辑+注入回调，可单测。
 * ① last_seen 超 offlineAfter → 置 offline + 推送 + 记 offlineSince；
 * ② offlineSince 超 grace（自判 offline 起算）→ running/waiting_confirm→interrupted、
 *    assigned→pending（清 agent_id），推送 Web。
 * 返回本次状态变化供测试断言。
 */
export function scanWatchdog(
  db: Database.Database,
  now: number,
  push: WatchdogPush,
  offlineSince: Map<number, number>,
  opts: WatchdogOptions = {},
): { offlined: number[]; graced: number[] } {
  const offlineAfter = opts.offlineAfterMs ?? LIMITS.OFFLINE_AFTER_S * 1000;
  const grace = opts.graceMs ?? LIMITS.GRACE_S * 1000;
  const offlined: number[] = [];
  const graced: number[] = [];

  const agents = db.prepare("SELECT id, user_id, status, last_seen_at FROM agents").all() as Array<{
    id: number;
    user_id: number;
    status: string;
    last_seen_at: string | null;
  }>;

  for (const agent of agents) {
    if (agent.status === 'online') {
      const lastSeen = agent.last_seen_at ? Date.parse(agent.last_seen_at) : 0;
      if (now - lastSeen > offlineAfter) {
        db.prepare("UPDATE agents SET status = 'offline' WHERE id = ?").run(agent.id);
        offlineSince.set(agent.id, now);
        push(agent.user_id, { type: 'agent.status', agent_id: agent.id, status: 'offline', last_seen_at: agent.last_seen_at });
        offlined.push(agent.id);
      } else {
        offlineSince.delete(agent.id);
      }
      continue;
    }
    // offline：grace 起算自判 offline 时刻
    const since = offlineSince.get(agent.id);
    if (since === undefined) continue;
    if (now - since > grace) {
      const tasks = db
        .prepare("SELECT id, user_id, public_id, status FROM tasks WHERE agent_id = ? AND status IN ('running','waiting_confirm','assigned')")
        .all(agent.id) as Array<{ id: number; user_id: number; public_id: string; status: string }>;
      for (const task of tasks) {
        if (task.status === 'assigned') {
          updateTaskStatus(db, task.id, task.user_id, ['assigned'], 'pending');
          db.prepare('UPDATE tasks SET agent_id = NULL WHERE id = ?').run(task.id);
        } else {
          updateTaskStatus(db, task.id, task.user_id, [task.status], 'interrupted');
        }
        push(task.user_id, { type: 'task.status', task_id: task.public_id, status: task.status === 'assigned' ? 'pending' : 'interrupted' });
      }
      offlineSince.delete(agent.id);
      graced.push(agent.id);
    }
  }
  return { offlined, graced };
}