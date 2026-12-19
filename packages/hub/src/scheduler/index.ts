import cron, { type ScheduledTask } from 'node-cron';
import type Database from 'better-sqlite3';
import type { ScheduleRow } from '../db/types.js';

/**
 * 调度器（PRD F7）：node-cron + 时区 + 幂等护栏。
 * DST 语义声明（consistency 审计）：依赖 node-cron 时区实现（不存在时刻跳过/歧义取首次）；
 *  MIN_FIRE_WINDOW_MS 幂等护栏防止 fall-back 双触发→重复建任务。
 */

export const MIN_FIRE_WINDOW_MS = 50_000;

export function shouldFire(schedule: Pick<ScheduleRow, 'enabled' | 'last_run_at'>, now: number): boolean {
  if (!schedule.enabled) return false;
  if (!schedule.last_run_at) return true;
  return now - Date.parse(schedule.last_run_at) >= MIN_FIRE_WINDOW_MS;
}

export type ScheduleCallback = (scheduleId: number) => void;

export class Scheduler {
  private jobs = new Map<number, ScheduledTask>();

  constructor(private db: Database.Database, private onCreate: ScheduleCallback) {}

  /** 单次 tick（可注入 now，供测试）：guard 通过→回调+更新 last_run_at */
  tickNow(scheduleId: number, now: number): boolean {
    const schedule = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId) as ScheduleRow | undefined;
    if (!schedule) return false;
    if (!shouldFire(schedule, now)) return false;
    this.db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(new Date(now).toISOString(), scheduleId);
    this.onCreate(scheduleId);
    return true;
  }

  sync(): void {
    const enabled = this.db.prepare('SELECT id FROM schedules WHERE enabled = 1').all() as Array<{ id: number }>;
    const enabledIds = new Set(enabled.map((r) => r.id));
    for (const [id, job] of this.jobs) {
      if (!enabledIds.has(id)) {
        job.stop();
        this.jobs.delete(id);
      }
    }
    for (const row of enabled) {
      if (this.jobs.has(row.id)) continue;
      this.register(row.id);
    }
  }

  private register(scheduleId: number): void {
    const schedule = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId) as ScheduleRow | undefined;
    if (!schedule) return;
    if (!cron.validate(schedule.cron)) return; // 非法 cron 跳过不崩溃
    const job = cron.schedule(
      schedule.cron,
      () => this.tickNow(scheduleId, Date.now()),
      { timezone: schedule.timezone },
    );
    this.jobs.set(scheduleId, job);
  }

  start(): void {
    this.sync();
  }

  stop(): void {
    for (const job of this.jobs.values()) job.stop();
    this.jobs.clear();
  }

  activeCount(): number {
    return this.jobs.size;
  }
}

function db0(db: Database.Database): Database.Database {
  return db;
}

function ownerOf(db: Database.Database, scheduleId: number): number | null {
  const row = db.prepare('SELECT user_id FROM schedules WHERE id = ?').get(scheduleId) as { user_id: number } | undefined;
  return row ? row.user_id : null;
}

