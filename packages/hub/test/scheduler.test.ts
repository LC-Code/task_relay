import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createProject, createSchedule, createUser, openDatabase, type HubDb } from '../src/db/index.js';
import { MIN_FIRE_WINDOW_MS, Scheduler, shouldFire } from '../src/scheduler/index.js';

let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  hub = openDatabase(join(mkdtempSync(join(tmpdir(), 'tr-sched-')), 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

function mkSchedule(overrides: Partial<Parameters<typeof createSchedule>[1]> = {}) {
  const u = createUser(db, { email: 'a@b.co', password_hash: 'h', name: 'n', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
  return {
    u,
    p,
    s: createSchedule(db, { user_id: u.id, project_id: p.id, agent_id: null, name: 'daily', cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt_template: '生成日报', enabled: 1, ...overrides }),
  };
}

describe('shouldFire（幂等护栏 + 启用开关）', () => {
  it('enabled=0 不触发', () => {
    const { s } = mkSchedule({ enabled: 0 });
    expect(shouldFire(s, Date.now())).toBe(false);
  });

  it('last_run_at 为空触发；窗口内（<50s）双触发拒绝；窗口外触发', () => {
    const { s } = mkSchedule();
    const now = Date.now();
    expect(shouldFire({ ...s, last_run_at: null }, now)).toBe(true);
    expect(shouldFire({ ...s, last_run_at: new Date(now - 10_000).toISOString() }, now)).toBe(false);
    expect(shouldFire({ ...s, last_run_at: new Date(now - MIN_FIRE_WINDOW_MS - 1000).toISOString() }, now)).toBe(true);
  });
});

describe('Scheduler（node-cron 接线 + tick 回调）', () => {
  it('tick：guard 通过→回调+更新 last_run_at；窗口内第二次 tick 跳过', () => {
    const { s } = mkSchedule({ cron: '* * * * *' });
    const fired: number[] = [];
    const sched = new Scheduler(db, (id) => fired.push(id));
    sched.tickNow(s.id, Date.now());
    expect(fired).toEqual([s.id]);
    const row = db.prepare('SELECT last_run_at FROM schedules WHERE id = ?').get(s.id) as { last_run_at: string };
    expect(row.last_run_at).toBeTruthy();
    sched.tickNow(s.id, Date.now() + 1000); // 窗口内
    expect(fired).toEqual([s.id]);
    sched.tickNow(s.id, Date.now() + MIN_FIRE_WINDOW_MS + 2000);
    expect(fired).toEqual([s.id, s.id]);
  });

  it('start/sync：enabled 计划注册、disabled 不注册、stop 清理', () => {
    const { s } = mkSchedule({ cron: '* * * * *' });
    const fired: number[] = [];
    const sched = new Scheduler(db, (id) => fired.push(id));
    sched.start();
    expect(sched.activeCount()).toBe(1);
    db.prepare('UPDATE schedules SET enabled = 0 WHERE id = ?').run(s.id);
    sched.sync();
    expect(sched.activeCount()).toBe(0);
    db.prepare('UPDATE schedules SET enabled = 1 WHERE id = ?').run(s.id);
    sched.sync();
    expect(sched.activeCount()).toBe(1);
    sched.stop();
    expect(sched.activeCount()).toBe(0);
  });

  it('非法 cron 注册失败不崩溃（记录日志跳过）', () => {
    const { s } = mkSchedule({ cron: 'not a cron' });
    const sched = new Scheduler(db, () => {});
    expect(() => sched.start()).not.toThrow();
    expect(sched.activeCount()).toBe(0);
    sched.stop();
  });
});
describe('DST 语义（cron-parser 实测，B9）', () => {
  function mkSchedule(cron: string, timezone: string) {
    const u = createUser(db, { email: `dst-${cron.replace(/\s/g, '')}@b.co`, password_hash: 'h', name: 'n', role: 'user', status: 'active' });
    const p = createProject(db, { user_id: u.id, name: 'p', repo_path: '/w', base_branch: 'm' });
    return createSchedule(db, { user_id: u.id, project_id: p.id, agent_id: null, name: 'dst', cron, timezone, prompt_template: 'p', enabled: 1 });
  }

  it('春季向前：不存在的 02:30 顺延为同日偏移后首个有效时刻（07:30Z），每日仅一次', () => {
    const s = mkSchedule('30 2 * * *', 'America/New_York');
    const fired: Date[] = [];
    const sched = new Scheduler(db, (id, at) => fired.push(at));
    sched.sync(Date.parse('2026-03-07T12:00:00Z'));
    const next = sched.nextFireFor(s.id, Date.parse('2026-03-07T12:00:00Z'));
    expect(next?.toISOString()).toBe('2026-03-08T07:30:00.000Z');
    sched.tick(Date.parse('2026-03-08T07:29:00Z'));
    expect(fired).toHaveLength(0);
    sched.tick(Date.parse('2026-03-08T07:30:00Z'));
    expect(fired).toHaveLength(1);
    sched.tick(Date.parse('2026-03-08T09:00:00Z')); // 同日不双触发
    expect(fired).toHaveLength(1);
    sched.stop();
  });

  it('秋季向后：歧义 01:30 取首次出现（05:30Z），第二次出现不双触发', () => {
    const s = mkSchedule('30 1 * * *', 'America/New_York');
    const fired: Date[] = [];
    const sched = new Scheduler(db, (id, at) => fired.push(at));
    sched.sync(Date.parse('2026-10-31T12:00:00Z'));
    const next = sched.nextFireFor(s.id, Date.parse('2026-10-31T12:00:00Z'));
    expect(next?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    sched.tick(Date.parse('2026-11-01T05:30:00Z'));
    expect(fired).toHaveLength(1);
    sched.tick(Date.parse('2026-11-01T06:30:00Z')); // 第二次出现（EST）不双触发
    expect(fired).toHaveLength(1);
    sched.stop();
  });
});
