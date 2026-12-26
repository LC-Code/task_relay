/**
 * 统计看板 DTO（T-110）：schema 契约测试——完整响应往返解析、冻结口径常量完整性
 * （分桶边界无缝隙/无重叠、四类失败桶、四阶段构成键）、strict 拒多余字段。
 */
import { describe, expect, it } from 'vitest';
import {
  DURATION_BUCKETS,
  FAILURE_CATEGORIES,
  STATS_RANGES,
  STATS_SCOPES,
  StatsOverviewResponseSchema,
  TIME_COMPOSITION_KEYS,
  type StatsOverview,
} from '../src/index.js';

function fixture(over: Partial<StatsOverview> = {}): StatsOverview {
  return {
    range: '30d',
    scope: 'mine',
    project_id: null,
    generated_at: '2026-12-26T12:00:00.000Z',
    range_start: '2026-11-26',
    range_end: '2026-12-26',
    summary: {
      avg_cycle_s: 1080,
      median_cycle_s: 720,
      waiting_share: 0.42,
      total_tokens: 14500000,
      peak_day: { date: '2026-12-05', tokens: 900000 },
      waiting_count: 3,
      waiting_longest_s: 93600,
      waiting_avg_s: 40000,
      waiting_oldest: { public_id: 'T-88', title: '卡住的任务' },
      completed_count: 110,
      failed_count: 10,
      cancelled_count: 1,
    },
    status_distribution: [
      { status: 'pending', count: 2 },
      { status: 'assigned', count: 1 },
      { status: 'running', count: 4 },
      { status: 'waiting_confirm', count: 3 },
      { status: 'done', count: 0 },
      { status: 'failed', count: 0 },
      { status: 'cancelled', count: 0 },
      { status: 'interrupted', count: 0 },
    ],
    daily: [{ date: '2026-12-14', tasks: 12, done: 10, failed: 2, cancelled: 0, tokens: 412000 }],
    duration_histogram: {
      buckets: DURATION_BUCKETS.map((b, i) => ({ label: b.label, min_s: b.min_s, max_s: b.max_s, count: i + 1 })),
      tail_share: 0.08,
    },
    priority_avg: [
      { priority: 'low', avg_s: 2280, count: 20 },
      { priority: 'medium', avg_s: 1320, count: 50 },
      { priority: 'high', avg_s: 840, count: 30 },
      { priority: 'urgent', avg_s: 360, count: 10 },
    ],
    failure_reasons: [
      { reason: 'idle_timeout', count: 4 },
      { reason: 'timeout', count: 3 },
      { reason: 'executor_error', count: 2 },
      { reason: 'cancelled', count: 1 },
    ],
    waiting_now: [
      { public_id: 'T-88', title: '卡住的任务', priority: 'high', project_id: 1, waiting_s: 93600 },
      { public_id: 'T-91', title: '另一个', priority: 'medium', project_id: 1, waiting_s: 32400 },
    ],
    time_composition: {
      segments: [
        { key: 'executing', seconds: 39600, share: 0.55 },
        { key: 'waiting_confirm', seconds: 25200, share: 0.35 },
        { key: 'queued', seconds: 5760, share: 0.08 },
        { key: 'other', seconds: 1440, share: 0.02 },
      ],
      exact_tasks: 40,
      approximate_tasks: 70,
    },
    tokens: {
      // T-125 合并口径：任务侧四列 + 对话侧 chat 列；total = 四列合计 + chat
      by_model: [
        { model: 'claude-sonnet-4-5', input: 8000000, output: 900000, cache_read: 5000000, cache_creation: 200000, chat: 400000, total: 14500000 },
      ],
      by_project: [{ project_id: 1, name: 'proj', total: 14500000 }],
      total: { input: 8000000, output: 900000, cache_read: 5000000, cache_creation: 200000, chat: 400000, total: 14500000 },
      cost_usd_ref: 8.4,
    },
    ...over,
  };
}

describe('StatsOverviewResponseSchema 契约', () => {
  it('完整响应往返解析恒等', () => {
    const f = fixture();
    expect(StatsOverviewResponseSchema.parse(f)).toEqual(f);
  });

  it('strict：多余字段拒绝（防 DTO 漂移）', () => {
    const f = fixture() as StatsOverview & Record<string, unknown>;
    f.extra = 1;
    expect(StatsOverviewResponseSchema.safeParse(f).success).toBe(false);
  });

  it('空形态（全零/null）也合法——空库响应契约', () => {
    const empty = fixture({
      summary: {
        avg_cycle_s: null,
        median_cycle_s: null,
        waiting_share: null,
        total_tokens: 0,
        peak_day: null,
        waiting_count: 0,
        waiting_longest_s: null,
        waiting_avg_s: null,
        waiting_oldest: null,
        completed_count: 0,
        failed_count: 0,
        cancelled_count: 0,
      },
      daily: [],
      waiting_now: [],
      time_composition: {
        segments: TIME_COMPOSITION_KEYS.map((key) => ({ key, seconds: 0, share: null })),
        exact_tasks: 0,
        approximate_tasks: 0,
      },
    });
    expect(StatsOverviewResponseSchema.parse(empty)).toEqual(empty);
  });
});

describe('冻结口径常量', () => {
  it('三档时间范围与两档范围', () => {
    expect(STATS_RANGES).toEqual(['7d', '30d', 'all']);
    expect(STATS_SCOPES).toEqual(['global', 'mine']);
  });

  it('完成时长分桶：五桶、边界无缝隙无重叠（10m/1h/4h/12h）、末桶无上界', () => {
    expect(DURATION_BUCKETS).toHaveLength(5);
    expect(DURATION_BUCKETS[0]!.min_s).toBe(0);
    for (let i = 1; i < DURATION_BUCKETS.length; i++) {
      expect(DURATION_BUCKETS[i]!.min_s).toBe(DURATION_BUCKETS[i - 1]!.max_s);
    }
    expect(DURATION_BUCKETS[4]!.max_s).toBeNull();
    expect(DURATION_BUCKETS.map((b) => b.label)).toEqual(['<10m', '10-60m', '1-4h', '4-12h', '>12h']);
  });

  it('失败四类与构成四阶段键序冻结', () => {
    expect(FAILURE_CATEGORIES).toEqual(['idle_timeout', 'timeout', 'executor_error', 'cancelled']);
    expect(TIME_COMPOSITION_KEYS).toEqual(['executing', 'waiting_confirm', 'queued', 'other']);
  });
});