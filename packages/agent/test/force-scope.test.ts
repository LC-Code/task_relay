/**
 * 强制升级回滚范围裁定（force-scope.ts，2026-12-26 孤儿执行态事故修复）纯函数测试。
 * 事故回归输入：frame tasks=[] + 活动源空 + 持久化残留 T-49（hub 侧早已终止）——
 * 旧行为把 T-49 纳入回滚（误滚终止态任务成果），新行为 T-49 进 stale（只清理不回滚）。
 */
import { describe, expect, it } from 'vitest';
import { resolveForceScope } from '../src/force-scope.js';

describe('resolveForceScope：帧 tasks 精确制（§8）', () => {
  it('帧 tasks 非空 → 范围 = 帧 tasks，不做孤儿判定（stale 恒空）', () => {
    const res = resolveForceScope(['T-9', 'T-8'], ['T-7'], ['T-9', 'T-8', 'T-49']);
    expect(res).toEqual({ scope: ['T-9', 'T-8'], source: 'frame-tasks', stale: [] });
  });

  it('帧 tasks 空数组/undefined（hub 零取消）→ 兜底 = 活动申报源', () => {
    const live = ['T-77', 'chat-5'];
    expect(resolveForceScope([], live, ['T-77'])).toEqual({ scope: ['T-77'], source: 'live-fallback', stale: [] });
    expect(resolveForceScope(undefined, live, ['T-77']).scope).toEqual(['T-77']);
  });

  it('兜底范围过滤 chat- 轮次（聊天非任务：无基线/回滚语义，同 hello 申报）', () => {
    const res = resolveForceScope(undefined, ['T-77', 'chat-5', 'chat-9'], ['T-77', 'chat-5']);
    expect(res.scope).toEqual(['T-77']);
    expect(res.stale).toEqual([]); // chat- 持久化条目也不进孤儿清单（非任务态）
  });
});

describe('resolveForceScope：孤儿对账（持久化残留 ≠ 回滚范围）', () => {
  it('事故回归：tasks=[] + 零活动 + 残留 T-49 → 范围空、T-49 进 stale（不回滚只清理）', () => {
    const res = resolveForceScope([], [], ['T-49']);
    expect(res.scope).toEqual([]);
    expect(res.source).toBe('live-fallback');
    expect(res.stale).toEqual(['T-49']);
  });

  it('活动在跑任务不被误判 stale（live ∩ persisted）；多残留全部入 stale', () => {
    const res = resolveForceScope(undefined, ['T-77'], ['T-77', 'T-49', 'T-50']);
    expect(res.scope).toEqual(['T-77']);
    expect(res.stale.sort()).toEqual(['T-49', 'T-50']);
  });

  it('question 等待中任务（无 executor 但在活动申报源）→ 进范围而非 stale', () => {
    // liveIds = runningExecutions ∪ questionTasks（cli.ts liveTaskIds 并集后传入）
    const res = resolveForceScope(undefined, ['T-88'], ['T-88']);
    expect(res.scope).toEqual(['T-88']);
    expect(res.stale).toEqual([]);
  });

  it('全残留零活动 → 范围空 + 全 stale（升级照常，零回滚对象）', () => {
    const res = resolveForceScope([], [], ['T-49', 'T-50']);
    expect(res.scope).toEqual([]);
    expect(res.stale).toEqual(['T-49', 'T-50']);
  });
});