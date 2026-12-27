/**
 * 升级通道与取消回滚协议扩展（docs/agent-upgrade.md §5/§6/§9，二期）：
 * - hello.caps 可选能力声明（向后兼容：无字段旧 agent 通过）；
 * - cancel.rollback 可选标志（§9 看板取消并回滚）；
 * - upgrade 下行帧 + upgrade_accepted/deferred/done/failed 上行帧（§6 帧表穷举）；
 * - 常量：AGENT_CAPS / UPGRADE_FAILED_STAGES / AGENT_UPGRADE_STATES / UPGRADE_INFLIGHT_STATES。
 * 第三方穷举测试（test/third-party/protocol）钉死既有帧集合不受影响——本文件覆盖新增面。
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_CAPS,
  AGENT_DOWN_FRAME,
  AGENT_UP_FRAME,
  AGENT_UPGRADE_STATES,
  AgentUpgradeInfoSchema,
  CancelSchema,
  CancelTaskRequestSchema,
  HelloSchema,
  UPGRADE_FAILED_STAGES,
  UPGRADE_INFLIGHT_STATES,
  UpgradeAcceptedSchema,
  UpgradeDeferredSchema,
  UpgradeDoneSchema,
  UpgradeFailedSchema,
  UpgradeSchema,
} from '../src/index.js';

const helloBase = {
  protocol: 1,
  hostname: 'agent-box',
  version: '0.3.0',
  project_id: 1,
  allowed_workdirs: ['/w'],
  max_concurrency: 2,
  running_tasks: [],
  completed_pending: [],
};

describe('hello.caps 能力声明（§5）', () => {
  it('缺省 caps 通过（旧 agent 向后兼容）', () => {
    expect(HelloSchema.safeParse(helloBase).success).toBe(true);
  });

  it('caps=["upgrade"] 通过；hub 判定可推送', () => {
    const r = HelloSchema.safeParse({ ...helloBase, caps: ['upgrade'] });
    expect(r.success).toBe(true);
    expect(r.success && r.data.caps).toContain('upgrade');
  });

  it('caps 边界：空数组通过（无能力声明）；超长条目/超 16 个拒绝；非字符串拒绝', () => {
    expect(HelloSchema.safeParse({ ...helloBase, caps: [] }).success).toBe(true);
    expect(HelloSchema.safeParse({ ...helloBase, caps: ['c'.repeat(33)] }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloBase, caps: Array.from({ length: 17 }, (_, i) => `c${i}`) }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloBase, caps: ['upgrade', 42] }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloBase, caps: 'upgrade' }).success).toBe(false);
  });

  it('AGENT_CAPS = [upgrade, inject, cache_clear, managed, chat_cancel]（已知能力枚举；inject=T-δ 指令注入、cache_clear=T-113 缓存清除、managed=T-136 Manager 托管形态、chat_cancel=T-137 聊天回合中断）', () => {
    expect([...AGENT_CAPS]).toEqual(['upgrade', 'inject', 'cache_clear', 'managed', 'chat_cancel']);
  });

  it('联合层面：hello 带 caps 通过；带未知多余键仍拒绝', () => {
    expect(AGENT_UP_FRAME.safeParse({ ...helloBase, type: 'hello', caps: ['upgrade'] }).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse({ ...helloBase, type: 'hello', junk: 1 }).success).toBe(false);
  });
});

describe('cancel.rollback 标志（§9）', () => {
  it('缺省（普通取消）与 rollback=true/false 均通过', () => {
    expect(CancelSchema.safeParse({ type: 'cancel', task_id: 'T-1' }).success).toBe(true);
    expect(CancelSchema.safeParse({ type: 'cancel', task_id: 'T-1', rollback: true }).success).toBe(true);
    expect(CancelSchema.safeParse({ type: 'cancel', task_id: 'T-1', rollback: false }).success).toBe(true);
  });

  it('rollback 非布尔 / 多余键拒绝', () => {
    expect(CancelSchema.safeParse({ type: 'cancel', task_id: 'T-1', rollback: 'yes' }).success).toBe(false);
    expect(CancelSchema.safeParse({ type: 'cancel', task_id: 'T-1', junk: 1 }).success).toBe(false);
  });

  it('CancelTaskRequestSchema：空体/rollback 布尔通过；多余键拒绝', () => {
    expect(CancelTaskRequestSchema.safeParse({}).success).toBe(true);
    expect(CancelTaskRequestSchema.safeParse({ rollback: true }).success).toBe(true);
    expect(CancelTaskRequestSchema.safeParse({ rollback: 'true' }).success).toBe(false);
    expect(CancelTaskRequestSchema.safeParse({ rollback: true, force: true }).success).toBe(false);
  });
});

describe('upgrade 帧族（§6 帧表）', () => {
  const sha = 'a'.repeat(64);

  it('upgrade 下行：最小载荷（version/src/sha256）与 force/tasks 变体', () => {
    expect(UpgradeSchema.safeParse({ type: 'upgrade', version: '0.3.0+x1', src: '/install/agent-src.tgz', sha256: sha }).success).toBe(true);
    expect(UpgradeSchema.safeParse({ type: 'upgrade', version: '0.3.0', src: '/install/agent-src.tgz', sha256: sha, force: true }).success).toBe(true);
    // §8 回滚范围精确制：force 帧携带被取消任务集
    expect(UpgradeSchema.safeParse({ type: 'upgrade', version: '0.3.0', src: '/s', sha256: sha, force: true, tasks: ['T-1', 'T-2'] }).success).toBe(true);
    expect(UpgradeSchema.safeParse({ type: 'upgrade', version: '0.3.0', src: '/s', sha256: sha, tasks: ['nope'] }).success).toBe(false);
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'upgrade', version: '0.3.0', src: '/install/agent-src.tgz', sha256: sha }).success).toBe(true);
  });

  it('upgrade 下行拒绝：sha256 非 64 hex / 缺 force 以外多余键 / version 缺失', () => {
    expect(UpgradeSchema.safeParse({ type: 'upgrade', version: '0.3.0', src: '/s', sha256: 'zz' }).success).toBe(false);
    expect(UpgradeSchema.safeParse({ type: 'upgrade', version: '0.3.0', src: '/s', sha256: sha, junk: 1 }).success).toBe(false);
    expect(UpgradeSchema.safeParse({ type: 'upgrade', src: '/s', sha256: sha }).success).toBe(false);
    expect(UpgradeSchema.safeParse({ type: 'upgrade', version: '0.3.0', sha256: sha }).success).toBe(false);
  });

  it('upgrade_accepted/done：version 必填 1..50', () => {
    expect(UpgradeAcceptedSchema.safeParse({ type: 'upgrade_accepted', version: '0.3.0' }).success).toBe(true);
    expect(UpgradeAcceptedSchema.safeParse({ type: 'upgrade_accepted' }).success).toBe(false);
    expect(UpgradeAcceptedSchema.safeParse({ type: 'upgrade_accepted', version: 'v'.repeat(51) }).success).toBe(false);
    expect(UpgradeDoneSchema.safeParse({ type: 'upgrade_done', version: '0.3.0+abc' }).success).toBe(true);
    expect(UpgradeDoneSchema.safeParse({ type: 'upgrade_done', version: '' }).success).toBe(false);
  });

  it('upgrade_deferred：running public_id 清单 + chat 计数', () => {
    expect(UpgradeDeferredSchema.safeParse({ type: 'upgrade_deferred', running: ['T-1', 'T-2'], chat: 1 }).success).toBe(true);
    expect(UpgradeDeferredSchema.safeParse({ type: 'upgrade_deferred', running: [], chat: 0 }).success).toBe(true);
    expect(UpgradeDeferredSchema.safeParse({ type: 'upgrade_deferred', running: ['nope'], chat: 0 }).success).toBe(false);
    expect(UpgradeDeferredSchema.safeParse({ type: 'upgrade_deferred', running: [], chat: -1 }).success).toBe(false);
    expect(UpgradeDeferredSchema.safeParse({ type: 'upgrade_deferred', running: [], chat: 1, junk: 1 }).success).toBe(false);
  });

  it('upgrade_failed：stage 六阶段枚举 + error 必填', () => {
    for (const stage of ['download', 'verify', 'swap', 'deps', 'rollback', 'restart']) {
      expect(UpgradeFailedSchema.safeParse({ type: 'upgrade_failed', stage, error: 'boom' }).success, stage).toBe(true);
    }
    expect(UpgradeFailedSchema.safeParse({ type: 'upgrade_failed', stage: 'install', error: 'boom' }).success).toBe(false);
    expect(UpgradeFailedSchema.safeParse({ type: 'upgrade_failed', stage: 'rollback' }).success).toBe(false);
    expect([...UPGRADE_FAILED_STAGES]).toHaveLength(6);
  });

  it('四上行帧入判别联合；带多余键拒绝', () => {
    expect(AGENT_UP_FRAME.safeParse({ type: 'upgrade_accepted', version: '0.3.0' }).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse({ type: 'upgrade_deferred', running: [], chat: 0 }).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse({ type: 'upgrade_done', version: '0.3.0' }).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse({ type: 'upgrade_failed', stage: 'swap', error: 'e' }).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse({ type: 'upgrade_done', version: '0.3.0', junk: 1 }).success).toBe(false);
  });
});

describe('升级状态常量（§4 徽章驱动）', () => {
  it('AGENT_UPGRADE_STATES = pushed/accepted/draining/done/failed', () => {
    expect([...AGENT_UPGRADE_STATES]).toEqual(['pushed', 'accepted', 'draining', 'done', 'failed']);
  });

  it('UPGRADE_INFLIGHT_STATES = pushed/accepted/draining（派发排除集合）', () => {
    expect([...UPGRADE_INFLIGHT_STATES]).toEqual(['pushed', 'accepted', 'draining']);
  });

  it('AgentUpgradeInfoSchema：draining/failed/done 三形态解析；多余键拒绝', () => {
    expect(AgentUpgradeInfoSchema.safeParse({ running: ['T-1'], chat: 2 }).success).toBe(true);
    expect(AgentUpgradeInfoSchema.safeParse({ stage: 'rollback', error: '冲突' }).success).toBe(true);
    expect(AgentUpgradeInfoSchema.safeParse({ version: '0.3.0' }).success).toBe(true);
    expect(AgentUpgradeInfoSchema.safeParse({}).success).toBe(true);
    expect(AgentUpgradeInfoSchema.safeParse({ stage: 'nope' }).success).toBe(false);
    expect(AgentUpgradeInfoSchema.safeParse({ junk: 1 }).success).toBe(false);
  });
});