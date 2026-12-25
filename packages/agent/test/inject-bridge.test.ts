import { describe, expect, it } from 'vitest';
import {
  buildSteerStream,
  handleTaskInjectFrame,
  TaskInjectBridge,
  wrapInjectContent,
  type InjectAckFn,
  type InjectItem,
} from '../src/inject-bridge.js';

interface AckRecord {
  item: InjectItem;
  state: 'queued' | 'injected' | 'dropped';
  reason?: string;
}

/** ack 记录替身（daemon 侧 ws 发帧调用点） */
function bridgeWith(): { bridge: TaskInjectBridge; acks: AckRecord[] } {
  const acks: AckRecord[] = [];
  const ack: InjectAckFn = (item, state, reason) => acks.push({ item, state, ...(reason ? { reason } : {}) });
  return { bridge: new TaskInjectBridge(ack), acks };
}

const item = (id: number, content = '请补充测试'): InjectItem => ({ messageId: id, content });

describe('wrapInjectContent（注入语境块）', () => {
  it('包裹【用户注入】语境块：执行方据此辨识注入来源与回合边界生效语义', () => {
    const wrapped = wrapInjectContent('请改用方案 B');
    expect(wrapped).toContain('【用户注入 · 来自伴随会话');
    expect(wrapped).toContain('回合边界生效');
    expect(wrapped.endsWith('\n请改用方案 B')).toBe(true);
  });
});

describe('TaskInjectBridge（即写/持有/幂等/回合边界）', () => {
  it('stdin 未就绪（未 attach）offer → 持有 + ack queued（下一轮 run attach 冲刷）', () => {
    const { bridge, acks } = bridgeWith();
    bridge.offer(item(7));
    expect(bridge.hasHeld()).toBe(true);
    expect(acks).toEqual([{ item: item(7), state: 'queued' }]);
    expect(bridge.takePendingWrites()).toBe(0); // 未写入不计回合
  });

  it('attach 登记写入函数并冲刷积压：逐条 ack injected + pendingWrites 计数', () => {
    const { bridge, acks } = bridgeWith();
    const written: string[] = [];
    bridge.offer(item(1));
    bridge.offer(item(2));
    expect(acks).toHaveLength(2); // 两条均 queued
    bridge.attach((content) => { written.push(content); return true; }, () => undefined);
    expect(written).toHaveLength(2);
    expect(written[0]).toContain(wrapInjectContent('请补充测试'));
    expect(acks.map((a) => a.state)).toEqual(['queued', 'queued', 'injected', 'injected']);
    expect(bridge.takePendingWrites()).toBe(2); // 两条写入各开一个新回合
    expect(bridge.takePendingWrites()).toBe(0); // 计数已取走复位
    expect(bridge.hasHeld()).toBe(false);
  });

  it('attach 后 offer → 即写即 ack injected（注入写入 stdin 即回执）', () => {
    const { bridge, acks } = bridgeWith();
    bridge.attach(() => true, () => undefined);
    bridge.offer(item(9, '补充一条'));
    expect(acks).toEqual([{ item: item(9, '补充一条'), state: 'injected' }]);
    expect(bridge.hasHeld()).toBe(false);
  });

  it('写入失败（stdin 关闭中）→ 留持有且不再 ack（hub 保持 queued 真值，下一轮 run 续传）', () => {
    const { bridge, acks } = bridgeWith();
    bridge.attach(() => false, () => undefined); // 不可写（EPIPE/已销毁）
    bridge.offer(item(3));
    expect(acks).toEqual([]); // 写入失败不回执：hub 已在 confirm 时置 queued，无迁移即无帧
    expect(bridge.hasHeld()).toBe(true);
    expect(bridge.takePendingWrites()).toBe(0);
  });

  it('幂等去重：已写入项重复 offer → 重报 injected；持有项重复 offer → 重报 queued', () => {
    const { bridge, acks } = bridgeWith();
    bridge.attach(() => true, () => undefined);
    bridge.offer(item(5, '第一条'));
    expect(acks[0].state).toBe('injected');
    bridge.offer(item(5, '第一条')); // 重连对账重发：已写入
    expect(acks[1]).toMatchObject({ state: 'injected' });
    expect(bridge.takePendingWrites()).toBe(1); // 重报不重复计数
    bridge.detach();
    bridge.offer(item(6, '第二条')); // 持有
    bridge.offer(item(6, '第二条')); // 重复投递：仍持有
    expect(acks[2]).toMatchObject({ state: 'queued' });
    expect(acks[3]).toMatchObject({ state: 'queued' });
  });

  it('detach 卸载写入函数：后续 offer 转持有（进程退出场景）；endInput 在 detach 后为 no-op', () => {
    const { bridge, acks } = bridgeWith();
    let ended = 0;
    bridge.attach(() => true, () => { ended += 1; });
    bridge.detach();
    bridge.offer(item(8));
    expect(acks[0]).toMatchObject({ state: 'queued' });
    expect(bridge.hasHeld()).toBe(true);
    bridge.endInput();
    expect(ended).toBe(0); // endFn 已随 detach 失效
  });

  it('endInput 收尾输入流（定终态路径）与 takePendingWrites 判定语义', () => {
    const { bridge } = bridgeWith();
    let ended = 0;
    bridge.attach(() => true, () => { ended += 1; });
    bridge.endInput();
    expect(ended).toBe(1);
  });
});

describe('handleTaskInjectFrame（daemon 帧入口：活动任务路由）', () => {
  it('已有桥（在跑任务）→ offer 经桥处理（写入或持有 + ack）', () => {
    const { bridge, acks } = bridgeWith();
    const created: number[] = [];
    handleTaskInjectFrame(
      { task_id: 'T-1', message_id: 11, content: 'x' },
      {
        getBridge: () => bridge,
        isTaskActive: () => true,
        createBridge: () => { created.push(1); return bridge; },
        ackDropped: () => { throw new Error('不该丢弃'); },
      },
    );
    expect(created).toEqual([]);
    expect(acks[0]).toMatchObject({ state: 'queued' }); // 未 attach → 持有
  });

  it('任务存活但无桥（waiting_confirm 窗口）→ 懒建桥持有（answer 接续 run 冲刷）', () => {
    const { bridge, acks } = bridgeWith();
    handleTaskInjectFrame(
      { task_id: 'T-1', message_id: 12, content: 'y' },
      {
        getBridge: () => undefined,
        isTaskActive: () => true,
        createBridge: () => bridge,
        ackDropped: () => { throw new Error('不该丢弃'); },
      },
    );
    expect(bridge.hasHeld()).toBe(true);
    expect(acks[0]).toMatchObject({ state: 'queued' });
  });

  it('无活动任务（已终态/本机无此任务）→ ack dropped（hub 收敛状态，reason 人读）', () => {
    const dropped: Array<{ taskId: string; item: InjectItem; reason: string }> = [];
    handleTaskInjectFrame(
      { task_id: 'T-2', message_id: 13, content: 'z' },
      {
        getBridge: () => undefined,
        isTaskActive: () => false,
        createBridge: () => { throw new Error('不该建桥'); },
        ackDropped: (taskId, it, reason) => dropped.push({ taskId, item: it, reason }),
      },
    );
    expect(dropped).toHaveLength(1);
    expect(dropped[0].taskId).toBe('T-2');
    expect(dropped[0].item).toEqual({ messageId: 13, content: 'z' });
    expect(dropped[0].reason).toContain('no active run');
  });
});

describe('buildSteerStream（sdk 后端 steering：推送式异步 iterable）', () => {
  it('初始 prompt 为第一条消息；注入 write 按序入队；每次 next 一条（一回合一消息）', async () => {
    const { stream, write } = buildSteerStream('初始任务');
    write('注入一');
    write('注入二');
    const it = stream[Symbol.asyncIterator]();
    const r1 = await it.next();
    const r2 = await it.next();
    const r3 = await it.next();
    expect(r1).toMatchObject({ done: false, value: { type: 'user', message: { role: 'user', content: '初始任务' } } });
    expect(r2.value).toMatchObject({ message: { content: '注入一' } });
    expect(r3.value).toMatchObject({ message: { content: '注入二' } });
  });

  it('队空挂起：write 推队唤醒挂起的 next（注入实时续流，不终结迭代）', async () => {
    const { stream, write } = buildSteerStream('初始');
    const it = stream[Symbol.asyncIterator]();
    const r1 = await it.next();
    expect(r1.value).toMatchObject({ message: { content: '初始' } });
    // next 挂起（队空）——async 函数体同步执行至 await 登记唤醒者后 write 触发 kick
    const p = it.next();
    write('注入到达');
    const r2 = await p;
    expect(r2).toMatchObject({ done: false, value: { message: { content: '注入到达' } } });
  });

  it('end 收尾：先排空已入队消息再 done；end 后 write 返回 false（不可再注入）', async () => {
    const { stream, write, end } = buildSteerStream('初始');
    write('待冲刷');
    end();
    expect(write('再注入')).toBe(false);
    const it = stream[Symbol.asyncIterator]();
    const r1 = await it.next();
    const r2 = await it.next();
    const r3 = await it.next();
    expect(r1.value).toMatchObject({ message: { content: '初始' } });
    expect(r2.value).toMatchObject({ message: { content: '待冲刷' } }); // 排空在先（注入消息不丢）
    expect(r3.done).toBe(true);
  });

  it('无注入直达收尾：初始消息后 end → done', async () => {
    const { stream, end } = buildSteerStream('初始');
    end();
    const it = stream[Symbol.asyncIterator]();
    const r1 = await it.next();
    const r2 = await it.next();
    expect(r1.value).toMatchObject({ message: { content: '初始' } });
    expect(r2.done).toBe(true);
  });
});