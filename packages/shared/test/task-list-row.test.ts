import { describe, expect, it } from 'vitest';
import { TASK_LIST_EXCLUDED_COLUMNS, TASK_LIST_ROW_COLUMNS, TaskListRowSchema } from '../src/dto.js';

/** 轻行列（T-90 列表瘦身契约形状：tasks 全列 − 6 重文本列） */
const LIGHT_ROW = {
  id: 1,
  public_id: 'T-1',
  user_id: 1,
  project_id: 1,
  agent_id: null,
  schedule_id: null,
  followup_of: null,
  parent_source: null,
  chat_session_id: null,
  kind: 'task',
  title: '示例任务',
  description: null,
  priority: 'medium',
  status: 'pending',
  permission_mode: null,
  timeout_s: null,
  max_budget_usd: null,
  auto_commit_push: 1,
  session_id: null,
  tokens_in: null,
  tokens_out: null,
  cost_usd: null,
  num_turns: null,
  live_diff_truncated: null,
  live_diff_at: null,
  archived_at: null,
  starred_at: null,
  created_at: '2026-01-01 00:00:00',
  assigned_at: null,
  requeue_attempts: 0,
  started_at: null,
  finished_at: null,
};

describe('TaskListRowSchema（T-90 列表瘦身契约）', () => {
  it('轻行列解析通过（契约形状与列表消费方一致）', () => {
    expect(TaskListRowSchema.safeParse(LIGHT_ROW).success).toBe(true);
  });

  it('SQL 列选择清单 = schema shape（列集与契约单一事实源）', () => {
    expect([...TASK_LIST_ROW_COLUMNS].sort()).toEqual(Object.keys(TaskListRowSchema.shape).sort());
  });

  it('重文本列恰为 6 个且与列选择清单互斥', () => {
    expect([...TASK_LIST_EXCLUDED_COLUMNS]).toEqual([
      'result_summary',
      'error',
      'model_usage_json',
      'diff_snapshot',
      'commits_json',
      'live_diff',
    ]);
    for (const col of TASK_LIST_EXCLUDED_COLUMNS) {
      expect(TASK_LIST_ROW_COLUMNS).not.toContain(col);
      expect(LIGHT_ROW).not.toHaveProperty(col);
    }
  });

  it('携带重列的行被 .strict() 拒绝（列表契约不含重列）', () => {
    expect(TaskListRowSchema.safeParse({ ...LIGHT_ROW, diff_snapshot: 'x' }).success).toBe(false);
  });
});