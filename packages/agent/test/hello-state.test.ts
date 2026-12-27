import { describe, it, expect } from 'vitest';
import { buildHelloCaps, buildRunningDeclaration } from '../src/hello-state.js';

/**
 * hello.caps 能力声明构造（T-136）：managed 仅 Manager 托管形态（TASKRELAY_MANAGER=1）声明。
 */
describe('buildHelloCaps', () => {
  it('standalone daemon → base caps without managed (web defaults to 独立运行)', () => {
    // T-137 融合：基 caps 含 chat_cancel（聊天回合中断能力声明）
    expect(buildHelloCaps(false)).toEqual(['upgrade', 'inject', 'cache_clear', 'chat_cancel']);
  });

  it('TASKRELAY_MANAGER=1 worker → caps include managed', () => {
    expect(buildHelloCaps(true)).toEqual(['upgrade', 'inject', 'cache_clear', 'managed', 'chat_cancel']);
  });
});

/**
 * hello.running_tasks 申报构造（T-55 假僵尸修复）：
 * 申报源 = 断线缓冲 ∪ 在跑执行器 ∪ question 等待中，过滤 chat- 轮次。
 */
describe('buildRunningDeclaration', () => {
  it('returns union of buffer, live executions, and question tasks', () => {
    const out = buildRunningDeclaration(['T-1'], ['T-2'], ['T-3']);
    expect([...out].sort()).toEqual(['T-1', 'T-2', 'T-3']);
  });

  it('deduplicates tasks present in multiple sources', () => {
    const out = buildRunningDeclaration(['T-1'], ['T-1', 'T-2'], ['T-1']);
    expect([...out].sort()).toEqual(['T-1', 'T-2']);
  });

  it('filters chat- rounds from every source (chat rounds are not tasks)', () => {
    const out = buildRunningDeclaration(['chat-5', 'T-1'], ['chat-6', 'T-2'], ['chat-7']);
    expect([...out].sort()).toEqual(['T-1', 'T-2']);
  });

  it('returns empty array when all sources are empty', () => {
    expect(buildRunningDeclaration([], [], [])).toEqual([]);
  });

  it('T-55 regression: empty buffer (silent disconnect window) still declares live execution', () => {
    // 断线 ~7s 窗口内 executor 执行长命令无事件 → 缓冲空；执行器在跑 → 必须申报，
    // 否则 hub 对账 zombie 分支（running 未申报 → zombie_interrupt，无宽限）误杀真任务
    const out = buildRunningDeclaration([], ['T-55'], []);
    expect(out).toEqual(['T-55']);
  });

  it('T-55 regression: waiting_confirm question task survives reconnect without buffer', () => {
    // question 已发出（缓冲无积压）后断线重连 → waiting_confirm 任务须申报，防 hub 误置 interrupted
    const out = buildRunningDeclaration([], [], ['T-56']);
    expect(out).toEqual(['T-56']);
  });
});