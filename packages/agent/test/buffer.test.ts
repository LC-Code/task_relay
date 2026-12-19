import { describe, expect, it } from 'vitest';
import { EventBuffer, PongTracker, backoffBase } from '../src/buffer.js';

describe('backoffBase（client-connection §1.4）', () => {
  it('1s 起指数退避、60s 封顶', () => {
    expect(backoffBase(0)).toBe(1000);
    expect(backoffBase(1)).toBe(2000);
    expect(backoffBase(3)).toBe(8000);
    expect(backoffBase(6)).toBe(60000);
    expect(backoffBase(10)).toBe(60000);
  });
});

describe('PongTracker（§1.3 连续 3 周期无 pong 判死）', () => {
  it('3 次未 pong 判死；收到 pong 重置', () => {
    const t = new PongTracker();
    expect(t.dead()).toBe(false);
    t.notePingSent();
    t.notePingSent();
    expect(t.dead()).toBe(false);
    t.notePingSent();
    expect(t.dead()).toBe(true);
    t.notePong();
    expect(t.dead()).toBe(false);
  });
});

describe('EventBuffer（断线缓冲：含终态、有序补传、溢出 gap）', () => {
  it('按 seq 有序 drain；乱序 append 也有序', () => {
    const b = new EventBuffer(100);
    b.append('T-1', 2, 'text', { text: 'c' });
    b.append('T-1', 0, 'text', { text: 'a' });
    b.append('T-1', 1, 'tool_use', { tool: 'Bash' });
    const drained = b.drain('T-1');
    expect(drained.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(b.drain('T-1')).toEqual([]); // drain 后清空
  });

  it('按任务隔离', () => {
    const b = new EventBuffer(100);
    b.append('T-1', 0, 'text', {});
    b.append('T-2', 0, 'text', {});
    expect(b.drain('T-1')).toHaveLength(1);
    expect(b.drain('T-2')).toHaveLength(1);
  });

  it('溢出丢最旧并记 gap 标记', () => {
    const b = new EventBuffer(3);
    for (let i = 0; i < 5; i++) b.append('T-1', i, 'text', { i });
    const drained = b.drain('T-1');
    expect(drained[0]).toMatchObject({ type: 'gap' });
    // max=3：5 次 append 后保留最后 3 条（2,3,4），溢出 2 条记 gap
    expect(drained.filter((e) => e.type !== 'gap').map((e) => e.seq)).toEqual([2, 3, 4]);
  });

  it('终态独立存储：takeTerminal 取出并从缓冲移除', () => {
    const b = new EventBuffer(100);
    b.appendTerminal('T-1', { type: 'complete', task_id: 'T-1', session_id: 's', result: 'r' });
    b.append('T-1', 0, 'text', {});
    expect(b.hasTerminal('T-1')).toBe(true);
    const term = b.takeTerminal('T-1');
    expect(term?.type).toBe('complete');
    expect(b.hasTerminal('T-1')).toBe(false);
    expect(b.drain('T-1')).toHaveLength(1);
  });

  it('同 seq 重复 append 幂等丢弃', () => {
    const b = new EventBuffer(100);
    b.append('T-1', 0, 'text', { v: 1 });
    b.append('T-1', 0, 'text', { v: 2 });
    const drained = b.drain('T-1');
    expect(drained).toHaveLength(1);
    expect((drained[0].payload as { v: number }).v).toBe(1);
  });
});