import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createAgent, createProject, createTask, createUser, openDatabase, updateTaskStatus, type HubDb } from '../src/db/index.js';
import { scanWatchdog } from '../src/ws/scan.js';

let hub: HubDb;
let db: Database.Database;
const pushes: Array<{ userId: number; event: Record<string, unknown> }> = [];
const push = (userId: number, event: Record<string, unknown>): void => {
  pushes.push({ userId, event });
};

beforeEach(() => {
  pushes.length = 0;
  hub = openDatabase(join(mkdtempSync(join(tmpdir(), 'tr-scan-')), 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

function agentWithTask(status: 'assigned' | 'running') {
  const u = createUser(db, { email: 'a@b.co', password_hash: 'h', name: 'n', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
  const a = createAgent(db, { user_id: u.id, project_id: p.id, name: 'a', token_hash: 'h', key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
  const t = createTask(db, { user_id: u.id, project_id: p.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
  updateTaskStatus(db, t.id, u.id, ['pending'], 'assigned');
  db.prepare('UPDATE tasks SET agent_id = ? WHERE id = ?').run(a.id, t.id);
  if (status === 'running') updateTaskStatus(db, t.id, u.id, ['assigned'], 'running');
  return { u, a, t };
}

describe('scanWatchdog（client-connection §1.3）', () => {
  it('last_seen 超 90s → offline + 推送 + 记 offlineSince', () => {
    const { a } = agentWithTask('running');
    db.prepare("UPDATE agents SET status='online', last_seen_at=? WHERE id=?").run(new Date(Date.now() - 100_000).toISOString(), a.id);
    const since = new Map<number, number>();
    const now = Date.now();
    const r1 = scanWatchdog(db, now, push, since);
    expect(r1.offlined).toEqual([a.id]);
    expect(since.get(a.id)).toBe(now);
    expect(pushes[0]?.event).toMatchObject({ type: 'agent.status', status: 'offline' });
    // grace 未到：不处置任务
    const r2 = scanWatchdog(db, now + 60_000, push, since);
    expect(r2.graced).toEqual([]);
    expect((db.prepare('SELECT status FROM tasks').get() as { status: string }).status).toBe('running');
  });

  it('grace（自判 offline 起 120s）超 → running→interrupted 推送；assigned→pending 保留 agent_id（派发审计）', () => {
    const { a, t } = agentWithTask('running');
    db.prepare("UPDATE agents SET status='offline', last_seen_at=? WHERE id=?").run(new Date(Date.now() - 200_000).toISOString(), a.id);
    const since = new Map<number, number>([[a.id, Date.now() - 200_000]]);
    const now = Date.now();
    const r = scanWatchdog(db, now, push, since);
    expect(r.graced).toEqual([a.id]);
    expect((db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as { status: string }).status).toBe('interrupted');
    expect((db.prepare('SELECT agent_id FROM tasks WHERE id=?').get(t.id) as { agent_id: number | null }).agent_id).toBe(a.id);
    expect(since.has(a.id)).toBe(false);
    expect(pushes.some((p) => p.event.type === 'task.status' && p.event.status === 'interrupted')).toBe(true);
  });

  it('在线且 last_seen 新鲜 → 无动作并清 offlineSince', () => {
    const { a } = agentWithTask('running');
    db.prepare("UPDATE agents SET status='online', last_seen_at=? WHERE id=?").run(new Date(Date.now() - 1000).toISOString(), a.id);
    const since = new Map<number, number>([[a.id, 1]]);
    const r = scanWatchdog(db, Date.now(), push, since);
    expect(r.offlined).toEqual([]);
    expect(r.graced).toEqual([]);
    expect(since.has(a.id)).toBe(false);
  });

  it('offline 但无 offlineSince 记录（Hub 重启）→ 跳过', () => {
    const { a, t } = agentWithTask('assigned');
    db.prepare("UPDATE agents SET status='offline' WHERE id=?").run(a.id);
    const r = scanWatchdog(db, Date.now() + 10_000_000, push, new Map());
    expect(r.graced).toEqual([]);
    expect((db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as { status: string }).status).toBe('assigned');
  });
});