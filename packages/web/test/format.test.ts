import { describe, expect, it } from 'vitest';
import { formatBytes, formatChatTime, formatDateTime, formatDuration, formatRelativeTime, parseDbTimestamp, parseJsonSafe, taskTimeInfo } from '../src/format';
import { task } from './helpers/fixtures';

describe('parseDbTimestamp', () => {
  it('SQLite 空格分隔 UTC（无时区标记）→ 按 UTC 解析而非本地时区', () => {
    expect(parseDbTimestamp('2026-12-18 01:02:03')).toBe(Date.parse('2026-12-18T01:02:03.000Z'));
  });
  it('带 Z 的 ISO 字符串 → 原样解析（行为不变）', () => {
    expect(parseDbTimestamp('2026-12-18T01:02:03.000Z')).toBe(Date.parse('2026-12-18T01:02:03.000Z'));
  });
  it('带时区偏移的 ISO 字符串 → 原样解析', () => {
    expect(parseDbTimestamp('2026-12-18T09:02:03+08:00')).toBe(Date.parse('2026-12-18T09:02:03+08:00'));
  });
  it('null / 空串 / 非法日期 → NaN', () => {
    expect(parseDbTimestamp(null)).toBeNaN();
    expect(parseDbTimestamp(undefined)).toBeNaN();
    expect(parseDbTimestamp('')).toBeNaN();
    expect(parseDbTimestamp('not-a-date')).toBeNaN();
  });
});

describe('formatDuration', () => {
  it('0 → "0s"', () => {
    expect(formatDuration(0)).toBe('0s');
  });
  it('秒级', () => {
    expect(formatDuration(45_000)).toBe('45s');
  });
  it('分+秒', () => {
    expect(formatDuration(65_000)).toBe('1m 5s');
  });
  it('时+分', () => {
    expect(formatDuration(3_723_000)).toBe('1h 2m');
  });
  it('负数按 0 处理', () => {
    expect(formatDuration(-5)).toBe('0s');
  });
});

describe('taskTimeInfo', () => {
  const now = Date.parse('2026-12-18T02:00:00.000Z');

  it('pending：created_at → now = 未认领时长', () => {
    const t = task({ status: 'pending', created_at: '2026-12-18T01:59:00.000Z' });
    expect(taskTimeInfo(t, now)).toMatchObject({ label: '未认领', value: '1m 0s' });
  });
  it('终态：created_at → finished_at = 创建→完成耗时（与 started_at 无关）', () => {
    const t = task({
      status: 'done',
      created_at: '2026-12-18T01:00:00.000Z',
      started_at: '2026-12-18T01:08:00.000Z',
      finished_at: '2026-12-18T01:10:00.000Z',
    });
    expect(taskTimeInfo(t, now)).toMatchObject({ label: '耗时', value: '10m 0s' });
  });
  it('终态 finished_at 缺失回退 now', () => {
    const t = task({ status: 'failed', created_at: '2026-12-18T01:50:00.000Z' });
    expect(taskTimeInfo(t, now)).toMatchObject({ label: '耗时', value: '10m 0s' });
  });
  it('终态 finished_at 不可解析 → 回退 now（不产出 NaN 时长）', () => {
    const t = task({ status: 'failed', created_at: '2026-12-18T01:50:00.000Z', finished_at: 'not-a-date' });
    expect(taskTimeInfo(t, now)).toMatchObject({ label: '耗时', value: '10m 0s' });
  });
  it('进行中：created_at → now = 已进行时长', () => {
    const t = task({ status: 'running', created_at: '2026-12-18T01:50:00.000Z', started_at: '2026-12-18T01:58:00.000Z' });
    expect(taskTimeInfo(t, now)).toMatchObject({ label: '已进行', value: '10m 0s' });
  });
  it('created_at 缺失 → 值回退 "—"', () => {
    const t = task({ status: 'pending', created_at: 'not-a-date' });
    expect(taskTimeInfo(t, now).value).toBe('—');
  });
  it('回归（+8h 虚高 bug）：created_at 为 SQLite 空格分隔 UTC → 时长不被时区偏移虚高', () => {
    // Hub 落库 datetime('now') = "2026-12-18 01:59:00"（UTC、无时区标记）；
    // 旧实现 Date.parse 误作本地时区（东八区）→ 未认领时长虚高 8h（"8h 1m"）。
    const t = task({ status: 'pending', created_at: '2026-12-18 01:59:00' });
    expect(taskTimeInfo(t, now)).toMatchObject({ label: '未认领', value: '1m 0s' });
  });
  it('回归：终态 finished_at 空格分隔 UTC → 耗时正确（创建→完成）', () => {
    const t = task({ status: 'done', created_at: '2026-12-18 01:00:00', finished_at: '2026-12-18 01:10:00' });
    expect(taskTimeInfo(t, now)).toMatchObject({ label: '耗时', value: '10m 0s' });
  });
});

describe('formatRelativeTime（移动端列表卡片）', () => {
  const now = Date.parse('2026-12-18T02:00:00.000Z');

  it('1 分钟内（含未来时刻时钟偏差）→ 刚刚', () => {
    expect(formatRelativeTime('2026-12-18T01:59:30.000Z', now)).toBe('刚刚');
    expect(formatRelativeTime('2026-12-18T02:05:00.000Z', now)).toBe('刚刚');
  });
  it('分钟 / 小时 / 天 阶梯', () => {
    expect(formatRelativeTime('2026-12-18T01:30:00.000Z', now)).toBe('30 分钟前');
    expect(formatRelativeTime('2026-12-18T00:00:00.000Z', now)).toBe('2 小时前');
    expect(formatRelativeTime('2026-12-16T02:00:00.000Z', now)).toBe('2 天前');
  });
  it('超 30 天 → 回退本地日期（不出现「365 天前」）', () => {
    expect(formatRelativeTime('2025-12-18T02:00:00.000Z', now)).toBe(
      new Date(Date.parse('2025-12-18T02:00:00.000Z')).toLocaleDateString(),
    );
  });
  it('null / 非法日期 → "—"', () => {
    expect(formatRelativeTime(null, now)).toBe('—');
    expect(formatRelativeTime('not-a-date', now)).toBe('—');
  });
  it('SQLite 空格分隔 UTC → 按 UTC 解析（不因时区误判提前 8h）', () => {
    expect(formatRelativeTime('2026-12-18 01:30:00', now)).toBe('30 分钟前');
  });
});

describe('formatBytes', () => {
  it('0 B', () => expect(formatBytes(0)).toBe('0 B'));
  it('KB', () => expect(formatBytes(1536)).toBe('1.5 KB'));
  it('MB', () => expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB'));
});

describe('formatDateTime', () => {
  it('null → "—"', () => {
    expect(formatDateTime(null)).toBe('—');
  });
  it('ISO 字符串 → 非空本地化文本', () => {
    expect(formatDateTime('2026-12-18T01:02:03.000Z')).not.toBe('');
  });
  it('非法日期 → "—"', () => {
    expect(formatDateTime('not-a-date')).toBe('—');
  });
  it('空格分隔 UTC → 按 UTC 时刻本地化（不再把 UTC 墙钟当本地时间显示）', () => {
    expect(formatDateTime('2026-12-18 01:02:03')).toBe(new Date(Date.parse('2026-12-18T01:02:03Z')).toLocaleString());
  });
});

describe('formatChatTime（T-78 对话中文短时间）', () => {
  // 基准 now = 本地 2026-12-25 12:00；isoOf 以本地时区构造 → UTC ISO（formatChatTime 解析回本地，往返时区无关）
  const now = new Date(2026, 11, 25, 12, 0, 0).getTime();
  const isoOf = (m: number, d: number, hh: number, mm: number): string => new Date(2026, m - 1, d, hh, mm).toISOString();

  it('今天 → 「今天 HH:mm」', () => {
    expect(formatChatTime(isoOf(12, 25, 9, 5), now)).toBe('今天 09:05');
  });
  it('昨天 → 「昨天 HH:mm」', () => {
    expect(formatChatTime(isoOf(12, 24, 23, 59), now)).toBe('昨天 23:59');
  });
  it('今年更早 → 「M/D HH:mm」', () => {
    expect(formatChatTime(isoOf(12, 1, 8, 3), now)).toBe('12/1 08:03');
  });
  it('跨年 → 「YYYY/M/D HH:mm」', () => {
    const lastYear = new Date(2025, 11, 30, 8, 3).toISOString();
    expect(formatChatTime(lastYear, now)).toBe('2025/12/30 08:03');
  });
  it('未来时刻（客户端时钟偏差）按今天兜底', () => {
    expect(formatChatTime(isoOf(12, 26, 8, 3), now)).toBe('今天 08:03');
  });
  it('分钟/小时补零', () => {
    expect(formatChatTime(isoOf(12, 25, 16, 3), now)).toBe('今天 16:03');
  });
  it('null / 非法 → 「—」', () => {
    expect(formatChatTime(null, now)).toBe('—');
    expect(formatChatTime(undefined, now)).toBe('—');
    expect(formatChatTime('not-a-date', now)).toBe('—');
  });
});

describe('parseJsonSafe', () => {
  it('合法 JSON → 解析值', () => {
    expect(parseJsonSafe<number[]>('["a","b"]')).toEqual(['a', 'b']);
  });
  it('null/空 → fallback null', () => {
    expect(parseJsonSafe(null)).toBeNull();
    expect(parseJsonSafe('')).toBeNull();
  });
  it('非法 JSON → fallback', () => {
    expect(parseJsonSafe('{oops', 'fallback')).toBe('fallback');
  });
});