import { CronExpressionParser, type CronExpression } from 'cron-parser';
import type Database from 'better-sqlite3';
import type { ScheduleRow } from '../db/types.js';

/**
 * 调度器（PRD F7 / arch §6）：cron-parser ticker + 时区 + 幂等护栏。
 * DST 语义（cron-parser 实测）：春季向前不存在的时刻顺延为同日偏移后的首个有效时刻；
 * 秋季向后的歧义时刻取首次出现；两者均每日仅触发一次；另加 50s 幂等护栏防双触发。
 */

export const MIN_FIRE_WINDOW_MS = 50_000;

/**
 * cron 最小间隔护栏（arch §6 / PRD F7：cron 最小间隔 5min）。
 * minute 字段判定：纯星号拒绝；步长形式（星号斜杠 N）需 N>=5；显式列表/区间展开后环形最小间隔需 >=5min。
 */
export function cronMinIntervalOk(cron: string): boolean {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const minute = fields[0];
  if (minute === '*') return false;
  const minutes = new Set<number>();
  const stepMatch = /^\*\/(\d+)$/.exec(minute);
  if (stepMatch) {
    const n = Number(stepMatch[1]);
    if (n < 5) return false;
    for (let m = 0; m < 60; m += n) minutes.add(m);
  } else {
    for (const part of minute.split(',')) {
      const range = /^(\d+)-(\d+)$/.exec(part);
      if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        if (a > b || a > 59 || b > 59) return false;
        for (let m = a; m <= b; m++) minutes.add(m);
      } else if (/^\d+$/.test(part)) {
        minutes.add(Number(part));
      } else {
        return false; // 不支持的 minute 语法保守拒绝
      }
    }
  }
  const sorted = [...minutes].sort((a, b) => a - b);
  if (sorted.length < 2) return sorted.length === 1;
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i] as number;
    const next = i === sorted.length - 1 ? (sorted[0] as number) + 60 : (sorted[i + 1] as number);
    if (next - cur < 5) return false;
  }
  return true;
}

/** cron 合法性校验（cron-parser） */
export function cronValid(cron: string): boolean {
  try {
    CronExpressionParser.parse(cron);
    return true;
  } catch {
    return false;
  }
}

export function shouldFire(schedule: Pick<ScheduleRow, 'enabled' | 'last_run_at'>, now: number): boolean {
  if (!schedule.enabled) return false;
  if (!schedule.last_run_at) return true;
  return now - Date.parse(schedule.last_run_at) >= MIN_FIRE_WINDOW_MS;
}

export type ScheduleCallback = (scheduleId: number, firedAt: Date) => void;

interface Job {
  id: number;
  expr: CronExpression;
  next: Date;
}

export class Scheduler {
  private jobs = new Map<number, Job>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private db: Database.Database,
    private onCreate: ScheduleCallback,
    private tickerMs = 20_000,
  ) {}

  private rowOf(id: number): ScheduleRow | undefined {
    return this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
  }

  private build(id: number, base?: Date): Job | null {
    const row = this.rowOf(id);
    if (!row || !row.enabled) return null;
    try {
      const expr = base
        ? CronExpressionParser.parse(row.cron, { tz: row.timezone, currentDate: base })
        : CronExpressionParser.parse(row.cron, { tz: row.timezone });
      return { id, expr, next: expr.next().toDate() };
    } catch {
      return null;
    }
  }

  /** 某调度在 fromMs 之后的下一次触发时刻（DST 语义可测入口） */
  nextFireFor(id: number, fromMs: number): Date | null {
    const job = this.build(id, new Date(fromMs));
    return job ? job.next : null;
  }

  sync(baseMs?: number): void {
    const enabled = this.db.prepare('SELECT id FROM schedules WHERE enabled = 1').all() as Array<{ id: number }>;
    const enabledIds = new Set(enabled.map((r) => r.id));
    for (const [id] of this.jobs) {
      if (!enabledIds.has(id)) this.jobs.delete(id);
    }
    for (const row of enabled) {
      if (this.jobs.has(row.id)) continue;
      const job = this.build(row.id, baseMs === undefined ? undefined : new Date(baseMs));
      if (job) this.jobs.set(row.id, job);
    }
  }

  tick(nowMs: number): void {
    for (const [id, job] of this.jobs) {
      if (job.next.getTime() > nowMs) continue;
      const row = this.rowOf(id);
      if (!row) {
        this.jobs.delete(id);
        continue;
      }
      if (shouldFire(row, nowMs)) {
        this.onCreate(id, job.next);
        this.db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(job.next.toISOString(), id);
      }
      const adv = this.build(id, job.next);
      if (adv) job.next = adv.next;
      else this.jobs.delete(id);
    }
  }

  /** 兼容测试入口：窗口护栏语义（不校验 cron 触发时刻） */
  tickNow(scheduleId: number, now: number): boolean {
    const schedule = this.rowOf(scheduleId);
    if (!schedule) return false;
    if (!shouldFire(schedule, now)) return false;
    this.db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(new Date(now).toISOString(), scheduleId);
    this.onCreate(scheduleId, new Date(now));
    return true;
  }

  start(): void {
    this.sync();
    this.timer = setInterval(() => this.tick(Date.now()), this.tickerMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.jobs.clear();
  }

  activeCount(): number {
    return this.jobs.size;
  }
}