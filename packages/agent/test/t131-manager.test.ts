/**
 * T-131 机器级 Manager（manager.ts）：配置校验 / worker config 生成 / 退避序列；
 * 监督闭环（worker 拉起、退避重启、升级退出码 75 全量重启）、热加载（加/删/轮换）、
 * key 对账（401 暂停、网络错误不动作）。spawn/fetch 注入替身 + fake timers。
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backoffDelay,
  buildWorkerConfig,
  ManagerController,
  UPGRADE_RESTART_EXIT_CODE,
  validateManagerConfig,
  type ManagerProc,
  type SpawnLike,
} from '../src/manager.js';

const TOKEN_A = 'tr_aaaaabbbbbcccccddddd';
const TOKEN_B = 'tr_bbbbbeeeeffffggggghh';
const BASE_CFG = {
  hub_url: 'wss://hub.example.com/api/agent/ws',
  defaults: {
    allowed_workdirs: ['/home/u'],
    max_concurrency: 1,
    permission_mode: 'bypass' as const,
    task_timeout_s: 21600,
  },
  keys: [{ label: 'machine-a', agent_token: TOKEN_A, allowed_workdirs: ['/home/u/repos/p1'] }],
};

class FakeProc extends EventEmitter implements ManagerProc {
  killed = false;
  kill(): void {
    this.killed = true;
  }
  exitNow(code: number | null): void {
    this.emit('exit', code);
  }
}

function makeSpawn() {
  const procs: FakeProc[] = [];
  const spawn: SpawnLike = (cmd, args, opts) => {
    void cmd;
    void args;
    void opts;
    const p = new FakeProc();
    procs.push(p);
    return p;
  };
  return { procs, spawn };
}

let dir: string;

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'tr-t131-mgr-'));
  writeFileSync(join(dir, 'manager.json'), JSON.stringify(BASE_CFG));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('validateManagerConfig', () => {
  it('合法配置通过（hub scheme + key 集 + defaults 必需集）', () => {
    const res = validateManagerConfig(BASE_CFG);
    expect(res.ok).toBe(true);
  });

  it('缺 keys / 坏 token / 重复 label / defaults 必需集缺 → 逐项报错', () => {
    expect(validateManagerConfig({ hub_url: 'wss://h/api/agent/ws', keys: [] }).ok).toBe(false);
    expect(validateManagerConfig({ ...BASE_CFG, keys: [{ label: 'a', agent_token: 'short' }] }).ok).toBe(false);
    expect(
      validateManagerConfig({
        ...BASE_CFG,
        keys: [
          { label: 'a', agent_token: TOKEN_A },
          { label: 'a', agent_token: TOKEN_B },
        ],
      }).ok,
    ).toBe(false);
    const noDefaults = validateManagerConfig({ hub_url: 'wss://h/api/agent/ws', keys: [{ label: 'a', agent_token: TOKEN_A }] });
    expect(noDefaults.ok).toBe(false);
    if (!noDefaults.ok) expect(noDefaults.errors).toContain('defaults.permission_mode');
  });

  it('非 loopback 的 ws:// 拒收（scheme 强校验）', () => {
    expect(validateManagerConfig({ ...BASE_CFG, hub_url: 'ws://remote.example.com/x' }).ok).toBe(false);
    expect(validateManagerConfig({ ...BASE_CFG, hub_url: 'ws://localhost:8082/x' }).ok).toBe(true);
  });
});

describe('buildWorkerConfig / backoffDelay', () => {
  it('worker config = defaults 底座 + key 覆盖', () => {
    const cfg = BASE_CFG;
    const wc = buildWorkerConfig(cfg, cfg.keys[0]!);
    expect(wc.hub_url).toBe(cfg.hub_url);
    expect(wc.agent_token).toBe(TOKEN_A);
    expect(wc.allowed_workdirs).toEqual(['/home/u/repos/p1']);
    expect(wc.permission_mode).toBe('bypass');
    const wc2 = buildWorkerConfig(cfg, { label: 'b', agent_token: TOKEN_B });
    expect(wc2.allowed_workdirs).toEqual(['/home/u']);
  });

  it('退避 1s→30s 封顶', () => {
    expect(backoffDelay(1)).toBe(1000);
    expect(backoffDelay(2)).toBe(2000);
    expect(backoffDelay(3)).toBe(4000);
    expect(backoffDelay(10)).toBe(30_000);
  });
});

describe('ManagerController 监督闭环', () => {
  it('start 按 key 拉起 worker 并落盘 worker config', () => {
    const { procs, spawn } = makeSpawn();
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn, reconcileIntervalMs: 60_000, watchIntervalMs: 60_000 });
    m.start();
    expect(m.workerLabels).toEqual(['machine-a']);
    expect(procs).toHaveLength(1);
    const wc = JSON.parse(readFileSync(join(dir, 'workers', 'machine-a', 'config.json'), 'utf8')) as { agent_token: string };
    expect(wc.agent_token).toBe(TOKEN_A);
    void m.shutdown();
  });

  it('worker 崩溃 → 退避后重启同一 key', () => {
    const { procs, spawn } = makeSpawn();
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn });
    m.start();
    expect(procs).toHaveLength(1);
    procs[0]!.exitNow(1);
    vi.advanceTimersByTime(1000);
    expect(procs).toHaveLength(2);
    void m.shutdown();
  });

  it('升级退出码 75 → 全量 worker 重启（机器级换包）', () => {
    const cfg = { ...BASE_CFG, keys: [...BASE_CFG.keys, { label: 'machine-b', agent_token: TOKEN_B }] };
    writeFileSync(join(dir, 'manager.json'), JSON.stringify(cfg));
    const { procs, spawn } = makeSpawn();
    const m = new ManagerController(cfg, dir, { spawnImpl: spawn });
    m.start();
    expect(procs).toHaveLength(2);
    procs[0]!.exitNow(UPGRADE_RESTART_EXIT_CODE);
    vi.advanceTimersByTime(300);
    // 退出 worker 自身无需 kill（已退）；另一 worker 被停 + 新两 worker 拉起
    expect(procs).toHaveLength(4);
    expect(procs[1]!.killed).toBe(true);
    void m.shutdown();
  });

  it('热加载：加 key 拉起 / 删 key 停 worker / token 轮换重启', () => {
    const { procs, spawn } = makeSpawn();
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn });
    m.start();
    const next = { ...BASE_CFG, keys: [...BASE_CFG.keys, { label: 'machine-b', agent_token: TOKEN_B }] };
    m.reload(next);
    expect(m.workerLabels).toEqual(['machine-a', 'machine-b']);
    expect(procs).toHaveLength(2);
    const rotated = { ...next, keys: next.keys.map((k) => (k.label === 'machine-a' ? { ...k, agent_token: TOKEN_B } : k)) };
    m.reload(rotated);
    expect(procs).toHaveLength(3); // machine-a 轮换重启 +1
    m.reload({ ...rotated, keys: rotated.keys.filter((k) => k.label !== 'machine-b') });
    expect(m.workerLabels).toEqual(['machine-a']);
    expect(procs[1]!.killed).toBe(true);
    void m.shutdown();
  });

  it('key 对账：401 → worker 暂停不重启；网络错误不动作', async () => {
    const { procs, spawn } = makeSpawn();
    let status = 200;
    let throwNext = false;
    const fetchImpl = vi.fn(async () => {
      if (throwNext) throw new Error('network down');
      return { status } as Response;
    });
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn, fetchImpl: fetchImpl as unknown as typeof fetch });
    m.start();
    throwNext = true;
    await m.reconcile();
    expect(procs).toHaveLength(1); // 网络错误不动作
    throwNext = false;
    status = 401;
    await m.reconcile();
    expect(m.isInvalid('machine-a')).toBe(true);
    expect(procs[0]!.killed).toBe(true);
    procs[0]!.exitNow(1); // 失效 worker 崩溃不重启
    vi.advanceTimersByTime(5000);
    expect(procs).toHaveLength(1);
    void m.shutdown();
  });

  it('shutdown 停全部 worker 且不再重启', () => {
    const { procs, spawn } = makeSpawn();
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn });
    m.start();
    void m.shutdown();
    expect(procs[0]!.killed).toBe(true);
    expect(m.workerLabels).toEqual([]);
  });
});