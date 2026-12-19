import { describe, expect, it } from 'vitest';
import { TicketStore } from '../src/ws/tickets.js';

describe('TicketStore（WS 一次性 ticket，security M2）', () => {
  it('issue/consume 单次有效', () => {
    const store = new TicketStore();
    const t = store.issue(7);
    expect(t.startsWith('wst_')).toBe(true);
    expect(store.consume(t)).toEqual({ userId: 7 });
    expect(store.consume(t)).toBeNull(); // 单次-use
  });

  it('过期拒绝', () => {
    const store = new TicketStore();
    const t = store.issue(7, 1);
    expect(store.consume(t, Date.now() + 2000)).toBeNull();
  });

  it('未知 ticket 拒绝；closeExpired 清理', () => {
    const store = new TicketStore();
    store.issue(1);
    store.issue(2);
    expect(store.consume('wst_unknown')).toBeNull();
    store.closeExpired(Date.now() + 31_000); // 推进到默认 30s TTL 之外
    expect(store.size()).toBe(0);
  });

  it('并发 consume 同一 ticket 仅一次成功（同步原子）', () => {
    const store = new TicketStore();
    const t = store.issue(3);
    const results = [store.consume(t), store.consume(t), store.consume(t)];
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });
});