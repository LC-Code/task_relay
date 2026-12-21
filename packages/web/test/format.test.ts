import { describe, expect, it } from 'vitest';
import { formatBytes, formatDateTime, formatDuration, parseJsonSafe, taskTimeInfo } from '../src/format';
import { task } from './helpers/fixtures';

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
  it('进行中：created_at → now = 已进行时长', () => {
    const t = task({ status: 'running', created_at: '2026-12-18T01:50:00.000Z', started_at: '2026-12-18T01:58:00.000Z' });
    expect(taskTimeInfo(t, now)).toMatchObject({ label: '已进行', value: '10m 0s' });
  });
  it('created_at 缺失 → 值回退 "—"', () => {
    const t = task({ status: 'pending', created_at: 'not-a-date' });
    expect(taskTimeInfo(t, now).value).toBe('—');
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