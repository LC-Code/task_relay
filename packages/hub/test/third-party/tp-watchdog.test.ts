/**
 * 第三方验收 I：看门狗（client-connection §1.3：last_seen>90s→offline；自判 offline 起
 * grace 120s→running/waiting_confirm→interrupted、assigned→pending；PRD §4.2 grace 自判 offline 起算）。
 * 方法：注入 now（纯函数），按真实两跳流程（先判 offline，再走 grace）验证起算点与边界。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { assignTask, createAgent, createProject, createTask, createUser, openDatabase, updateTaskStatus, type HubDb } from '../../src/db/index.js';
import { scanWatchdog } from '../../src/ws/scan.js';

let hub: HubDb;
let db: Database.Database;
const pushes: Array<{ userId: number; event: Record<string, unknown> }> = [];
const push = (userId: number, event: Record<string, unknown>): void => {
  pushes.push({ userId, event });
};

beforeEach(() => {
  pushes.length = 0;
  hub = openDatabase(join(mkdtempSync(join(tmpdir(), 'tr-tp-watch-')), 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

let hashSeq = 0;
function agentWith(status: 'running' | 'waiting_confirm' | 'assigned') {
  const u = createUser(db, { email: `w${Math.random().toString(36).slice(2, 10)}@tp.test`, password_hash: 'h', name: 'w', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
  const a = createAgent(db, { user_id: u.id, project_id: p.id, name: `a${hashSeq}`, token_hash: `h${(hashSeq++).toString(16).padStart(4, '0')}`, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
  const t = createTask(db, { user_id: u.id, project_id: p.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
  assignTask(db, t.id, u.id, a.id);
  if (status !== 'assigned') updateTaskStatus(db, t.id, u.id, ['assigned'], status);
  db.prepare("UPDATE agents SET status='online', last_seen_at=? WHERE id=?").run(new Date(Date.now() - 1000).toISOString(), a.id);
  return { u, a, t };
}

const T0 = 1_000_000_000_000; // 固定注入时刻，避免真实时钟漂移

describe('I1 offline 判定边界（90s）', () => {
  it('last_seen 恰 90s → 不判 offline（严格 >）；90s+1ms → 判 offline 且 offlineSince=本次 now', () => {
    const { a } = agentWith('running');
    db.prepare("UPDATE agents SET last_seen_at=? WHERE id=?").run(new Date(T0 - 90_000).toISOString(), a.id);
    const since = new Map<number, number>();
    expect(scanWatchdog(db, T0, push, since).offlined).toEqual([]);
    db.prepare("UPDATE agents SET last_seen_at=? WHERE id=?").run(new Date(T0 - 90_001).toISOString(), a.id);
    const r = scanWatchdog(db, T0, push, since);
    expect(r.offlined).toEqual([a.id]);
    expect(since.get(a.id)).toBe(T0); // grace 起算点=自判 offline 时刻
    expect(pushes.some((p) => p.event.type === 'agent.status' && p.event.status === 'offline')).toBe(true);
  });

  it('在线且 last_seen 新鲜 → 无动作并清 offlineSince', () => {
    const { a } = agentWith('running');
    db.prepare("UPDATE agents SET last_seen_at=? WHERE id=?").run(new Date(T0 - 1000).toISOString(), a.id);
    const since = new Map<number, number>([[a.id, 123]]);
    const r = scanWatchdog(db, T0, push, since);
    expect(r.offlined).toEqual([]);
    expect(r.graced).toEqual([]);
    expect(since.has(a.id)).toBe(false);
  });
});

describe('I2 grace 起算点与边界（自判 offline 起 120s）', () => {
  it('grace 自判 offline 起算（非 last_seen 起算）：判 offline 后恰 120s 不处置，+1ms 处置', () => {
    const { a, t } = agentWith('running');
    // last_seen 远早于判定点：若 grace 错误地自 last_seen 起算会提前处置
    db.prepare("UPDATE agents SET last_seen_at=? WHERE id=?").run(new Date(T0 - 500_000).toISOString(), a.id);
    const since = new Map<number, number>();
    scanWatchdog(db, T0, push, since); // T0 判 offline（自判时刻）
    expect(since.get(a.id)).toBe(T0);
    // T0+119s：未过 grace
    db.prepare("UPDATE agents SET last_seen_at=? WHERE id=?").run(new Date(T0 - 500_000).toISOString(), a.id);
    db.prepare("UPDATE agents SET status='offline' WHERE id=?").run(a.id);
    expect(scanWatchdog(db, T0 + 119_000, push, since).graced).toEqual([]);
    expect((db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as { status: string }).status).toBe('running');
    // T0+120s 恰界：严格 > 才处置
    db.prepare("UPDATE agents SET status='offline' WHERE id=?").run(a.id);
    expect(scanWatchdog(db, T0 + 120_000, push, since).graced).toEqual([]);
    // T0+120s+1ms：处置
    db.prepare("UPDATE agents SET status='offline' WHERE id=?").run(a.id);
    expect(scanWatchdog(db, T0 + 120_001, push, since).graced).toEqual([a.id]);
    expect((db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as { status: string }).status).toBe('interrupted');
  });

  it('running/waiting_confirm → interrupted 并推送；处置后清 offlineSince（不重复处置）', () => {
    for (const st of ['running', 'waiting_confirm'] as const) {
      const { a, t, u } = agentWith(st);
      db.prepare("UPDATE agents SET status='offline' WHERE id=?").run(a.id);
      const since = new Map<number, number>([[a.id, T0 - 200_000]]);
      const r = scanWatchdog(db, T0, push, since);
      expect(r.graced).toEqual([a.id]);
      expect((db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as { status: string }).status).toBe('interrupted');
      expect(since.has(a.id)).toBe(false);
      expect(pushes.some((p) => p.userId === u.id && p.event.type === 'task.status' && p.event.status === 'interrupted')).toBe(true);
      // 二次扫描不重复处置
      expect(scanWatchdog(db, T0 + 60_000, push, since).graced).toEqual([]);
    }
  });

  it('assigned → pending（回队）+ 推送 pending（实现保留 agent_id 作派发审计；cc §1.3 未要求清空——记录项）', () => {
    const { a, t } = agentWith('assigned');
    db.prepare("UPDATE agents SET status='offline' WHERE id=?").run(a.id);
    const since = new Map<number, number>([[a.id, T0 - 200_000]]);
    const r = scanWatchdog(db, T0, push, since);
    expect(r.graced).toEqual([a.id]);
    const row = db.prepare('SELECT status, agent_id FROM tasks WHERE id=?').get(t.id) as { status: string; agent_id: number | null };
    expect(row.status).toBe('pending');
    // 验收通报项：Phase1 早期实现清空 agent_id，现实现改为保留（scan.ts 注释：pending_to_running 归属校验依据）。
    // cc §1.3/arch §3 均未规定清空或保留 → 不作为阻塞，记录设计变更。
    expect(pushes.some((p) => p.event.type === 'task.status' && p.event.status === 'pending')).toBe(true);
  });

  it('offline 但无 offlineSince 记录（Hub 重启语义）→ 跳过不处置', () => {
    const { a, t } = agentWith('running');
    db.prepare("UPDATE agents SET status='offline' WHERE id=?").run(a.id);
    const r = scanWatchdog(db, T0 + 10_000_000, push, new Map());
    expect(r.graced).toEqual([]);
    expect((db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as { status: string }).status).toBe('running');
  });
});