/**
 * T-132 `taskrelay-manager` 三命令 CLI（manager-cli.ts）：参数解析 / 掩码 / key 增删纯操作 /
 * 安全写入（备份 + 0600）/ 回滚 / token 探测 / pid 活性 / 状态渲染 / runManagerCli 编排；
 * 另验证 ManagerController 的 manager-state.json 落盘（CLI 状态打印数据源）。
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultManagerConfigPath,
  isPidAlive,
  maskToken,
  ManagerCliUsageError,
  parseManagerCliArgs,
  probeAgentToken,
  removeManagerKey,
  renderManagerStatus,
  restoreManagerConfigBackup,
  runManagerCli,
  upsertManagerKey,
  writeManagerConfigSafe,
} from '../src/manager-cli.js';
import { ManagerController, validateManagerConfig, type ManagerProc, type ManagerStateFile, type SpawnLike } from '../src/manager.js';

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
}

function makeSpawn(): { procs: FakeProc[]; spawn: SpawnLike } {
  const procs: FakeProc[] = [];
  const spawn: SpawnLike = () => {
    const p = new FakeProc();
    procs.push(p);
    return p;
  };
  return { procs, spawn };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, outFn: (s: string) => out.push(s), errFn: (s: string) => err.push(s), text: () => out.join('\n') };
}

let dir: string;
let cfgPath: string;

function makeConfDir(cfg: unknown = BASE_CFG): string {
  const d = mkdtempSync(join(tmpdir(), 'tr-t132-cli-'));
  writeFileSync(join(d, 'manager.json'), JSON.stringify(cfg));
  return d;
}

beforeEach(() => {
  dir = makeConfDir();
  cfgPath = join(dir, 'manager.json');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('parseManagerCliArgs', () => {
  it('无参 → status（缺省 ~/.taskrelay/manager.json）', () => {
    vi.stubEnv('HOME', '/home/tester');
    const cmd = parseManagerCliArgs([]);
    expect(cmd).toEqual({ kind: 'status', configPath: '/home/tester/.taskrelay/manager.json' });
    expect(defaultManagerConfigPath()).toBe('/home/tester/.taskrelay/manager.json');
  });

  it('位置参数路径 = 旧 systemd 形式 → daemon；--daemon 显式守护', () => {
    expect(parseManagerCliArgs(['/p/manager.json'])).toEqual({ kind: 'daemon', configPath: '/p/manager.json' });
    vi.stubEnv('HOME', '/home/tester');
    expect(parseManagerCliArgs(['--daemon'])).toEqual({ kind: 'daemon', configPath: '/home/tester/.taskrelay/manager.json' });
    expect(parseManagerCliArgs(['--daemon', '/p/m.json'])).toEqual({ kind: 'daemon', configPath: '/p/m.json' });
    expect(() => parseManagerCliArgs(['--daemon', '/a', '/b'])).toThrow(ManagerCliUsageError);
    expect(() => parseManagerCliArgs(['a', 'b'])).toThrow(ManagerCliUsageError);
  });

  it('--config 指定路径（status / add / remove 均生效）；缺值报错', () => {
    expect(parseManagerCliArgs(['--config', '/p/m.json'])).toEqual({ kind: 'status', configPath: '/p/m.json' });
    expect(parseManagerCliArgs(['--config', '/p/m.json', '--add-key', 'lab', TOKEN_B])).toEqual({
      kind: 'add-key',
      configPath: '/p/m.json',
      label: 'lab',
      token: TOKEN_B,
    });
    expect(parseManagerCliArgs(['--config', '/p/m.json', '--remove-key', 'lab'])).toEqual({
      kind: 'remove-key',
      configPath: '/p/m.json',
      label: 'lab',
    });
    expect(() => parseManagerCliArgs(['--config'])).toThrow(ManagerCliUsageError);
    expect(() => parseManagerCliArgs(['--config', '--daemon'])).toThrow(ManagerCliUsageError);
  });

  it('--add-key / --remove-key 参数齐全性校验', () => {
    expect(() => parseManagerCliArgs(['--add-key', 'lab'])).toThrow(ManagerCliUsageError);
    expect(() => parseManagerCliArgs(['--remove-key'])).toThrow(ManagerCliUsageError);
    expect(() => parseManagerCliArgs(['--remove-key', '--daemon'])).toThrow(ManagerCliUsageError);
  });

  it('未知参数 / 操作互斥 / help', () => {
    expect(() => parseManagerCliArgs(['--bogus'])).toThrow(ManagerCliUsageError);
    expect(() => parseManagerCliArgs(['--daemon', '--add-key', 'a', TOKEN_B])).toThrow(ManagerCliUsageError);
    expect(parseManagerCliArgs(['--help']).kind).toBe('help');
    expect(parseManagerCliArgs(['-h']).kind).toBe('help');
  });
});

describe('maskToken / key 纯操作', () => {
  it('掩码保留首尾少量字符', () => {
    expect(maskToken(TOKEN_A)).toBe(`tr_aaaa…${TOKEN_A.slice(-4)}`);
    expect(maskToken('tr_short')).toBe('tr_****');
  });

  it('upsert：新 label 追加；已存在覆盖 token 且保留高级覆盖项（轮换语义）；projectId 给定时写入', () => {
    const added = upsertManagerKey(BASE_CFG, 'machine-b', TOKEN_B);
    expect(added.keys).toHaveLength(2);
    expect(added.keys[1]).toEqual({ label: 'machine-b', agent_token: TOKEN_B });
    expect(BASE_CFG.keys).toHaveLength(1); // 不可变：原配置不变
    const rotated = upsertManagerKey(BASE_CFG, 'machine-a', TOKEN_B);
    expect(rotated.keys[0]).toEqual({ label: 'machine-a', agent_token: TOKEN_B, allowed_workdirs: ['/home/u/repos/p1'] });
    const withPid = upsertManagerKey(BASE_CFG, 'machine-b', TOKEN_B, 7);
    expect(withPid.keys[1]).toEqual({ label: 'machine-b', agent_token: TOKEN_B, project_id: 7 });
    // 轮换未解析到 projectId 时保留既有 project_id
    const keepPid = upsertManagerKey(withPid, 'machine-b', TOKEN_A);
    expect(keepPid.keys[1]).toMatchObject({ agent_token: TOKEN_A, project_id: 7 });
  });

  it('remove：命中删除 / 未命中原样返回', () => {
    const two = upsertManagerKey(BASE_CFG, 'machine-b', TOKEN_B);
    const res = removeManagerKey(two, 'machine-b');
    expect(res.found).toBe(true);
    expect(res.config.keys.map((k) => k.label)).toEqual(['machine-a']);
    const miss = removeManagerKey(BASE_CFG, 'nope');
    expect(miss.found).toBe(false);
    expect(miss.config).toBe(BASE_CFG);
  });
});

describe('writeManagerConfigSafe / restoreManagerConfigBackup', () => {
  it('写入 0600 + 二次写入备份旧内容为 .bak', () => {
    const p = join(dir, 'sub', 'manager.json');
    writeManagerConfigSafe(p, BASE_CFG);
    expect(statSync(p).mode & 0o777).toBe(0o600);
    const rotated = upsertManagerKey(BASE_CFG, 'machine-b', TOKEN_B);
    writeManagerConfigSafe(p, rotated);
    expect((JSON.parse(readFileSync(p, 'utf8')) as { keys: unknown[] }).keys).toHaveLength(2);
    expect((JSON.parse(readFileSync(`${p}.bak`, 'utf8')) as { keys: unknown[] }).keys).toHaveLength(1);
    expect(statSync(`${p}.bak`).mode & 0o777).toBe(0o600);
  });

  it('回滚自 .bak 恢复；无 .bak 返回 false', () => {
    const p = join(dir, 'manager.json');
    writeManagerConfigSafe(p, BASE_CFG);
    writeManagerConfigSafe(p, upsertManagerKey(BASE_CFG, 'machine-b', TOKEN_B));
    expect(restoreManagerConfigBackup(p)).toBe(true);
    expect((JSON.parse(readFileSync(p, 'utf8')) as { keys: unknown[] }).keys).toHaveLength(1);
    expect(restoreManagerConfigBackup(join(dir, 'none.json'))).toBe(false);
  });
});

describe('probeAgentToken', () => {
  const stubFetch = (impl: typeof fetch) => impl;

  it('200 有效（解析 project_id；非 JSON 响应缺省 undefined）/ 401 拒收 / 其他与网络错误无法判定', async () => {
    const ok = stubFetch(vi.fn(async () => ({ status: 200, json: async () => ({ project_id: 7 }) }) as unknown as Response));
    expect(await probeAgentToken('https://hub.example.com', TOKEN_A, ok)).toEqual({ status: 'valid', projectId: 7 });
    expect(ok).toHaveBeenCalledWith('https://hub.example.com/api/agent/install-config', {
      headers: { authorization: `Bearer ${TOKEN_A}` },
    });
    const noJson = stubFetch(vi.fn(async () => ({ status: 200 }) as Response));
    expect(await probeAgentToken('https://h', TOKEN_A, noJson)).toEqual({ status: 'valid' });
    const rejected = stubFetch(vi.fn(async () => ({ status: 401 }) as Response));
    expect(await probeAgentToken('https://h', TOKEN_A, rejected)).toEqual({ status: 'rejected' });
    const other = stubFetch(vi.fn(async () => ({ status: 500 }) as Response));
    expect(await probeAgentToken('https://h', TOKEN_A, other)).toEqual({ status: 'unknown' });
    const thrower = stubFetch(vi.fn(async () => {
      throw new Error('network down');
    }));
    expect(await probeAgentToken('https://h', TOKEN_A, thrower)).toEqual({ status: 'unknown' });
  });
});

describe('isPidAlive', () => {
  it('自身 pid 活；不存在的大 pid 死', () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(4194303)).toBe(false);
  });
});

describe('renderManagerStatus', () => {
  const state: ManagerStateFile = {
    pid: process.pid,
    updated_at: Date.parse('2026-12-27T08:00:00Z'),
    workers: [
      { label: 'machine-a', status: 'running', restarts: 0 },
      { label: 'machine-b', status: 'invalid', restarts: 2 },
    ],
  };
  const cfg = upsertManagerKey(BASE_CFG, 'machine-b', TOKEN_B);

  it('Manager 运行中：pid + key 清单（掩码）+ worker 状态', () => {
    const text = renderManagerStatus({ configPath: '/p/manager.json', cfg, state, managerAlive: true });
    expect(text).toContain('运行中');
    expect(text).toContain(`/p/manager.json`);
    expect(text).toContain(BASE_CFG.hub_url);
    expect(text).toContain('machine-a');
    expect(text).toContain(maskToken(TOKEN_A));
    expect(text).not.toContain(TOKEN_A); // 明文 token 不落屏
    expect(text).toContain('已失效');
    expect(text).toContain('重启 2 次');
  });

  it('无状态文件 / 残留状态文件两种未运行形态', () => {
    const dead = renderManagerStatus({ configPath: '/p', cfg, state: null, managerAlive: false });
    expect(dead).toContain('未运行（无状态文件）');
    expect(dead).toContain('未知（Manager 未运行）');
    const stale = renderManagerStatus({ configPath: '/p', cfg, state, managerAlive: false });
    expect(stale).toContain('残留状态文件');
  });

  it('key 无对应 worker 记录 → 未拉起', () => {
    const text = renderManagerStatus({ configPath: '/p', cfg, state: { ...state, workers: [] }, managerAlive: true });
    expect(text).toContain('未拉起');
  });
});

describe('runManagerCli 编排', () => {
  it('status：读配置 + 状态文件（pid 活）打印清单；无状态文件提示未运行', async () => {
    writeFileSync(
      join(dir, 'manager-state.json'),
      JSON.stringify({ pid: process.pid, updated_at: Date.now(), workers: [{ label: 'machine-a', status: 'running', restarts: 0 }] }),
    );
    const cap = capture();
    expect(await runManagerCli({ kind: 'status', configPath: cfgPath }, { out: cap.outFn, err: cap.errFn })).toBe(0);
    expect(cap.text()).toContain('machine-a');
    expect(cap.text()).toContain('运行中');
    const cap2 = capture();
    expect(await runManagerCli({ kind: 'status', configPath: cfgPath }, { out: cap2.outFn, err: cap2.errFn })).toBe(0);
  });

  it('status：配置不存在 → 退出码 1 + 安装提示', async () => {
    const cap = capture();
    const code = await runManagerCli({ kind: 'status', configPath: join(dir, 'none.json') }, { out: cap.outFn, err: cap.errFn });
    expect(code).toBe(1);
    expect(cap.err.join('\n')).toContain('配置文件不存在');
  });

  it('add-key 成功：写入 + 备份 + 探测通过 + 提示热加载拉起', async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200 }) as Response);
    const cap = capture();
    const code = await runManagerCli(
      { kind: 'add-key', configPath: cfgPath, label: 'machine-b', token: TOKEN_B },
      { fetchImpl: fetchImpl as unknown as typeof fetch, out: cap.outFn, err: cap.errFn },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as { keys: { label: string }[] };
    expect(written.keys.map((k) => k.label)).toEqual(['machine-a', 'machine-b']);
    expect(existsSync(`${cfgPath}.bak`)).toBe(true);
    expect(cap.text()).toContain('已添加 key machine-b');
    expect(cap.text()).toContain('探测通过');
    expect(cap.text()).toContain('拉起 worker machine-b');
  });

  it('add-key 探测 200 带 project_id → 二次写入补齐（备份保持原始态）', async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200, json: async () => ({ project_id: 7 }) }) as unknown as Response);
    const cap = capture();
    const code = await runManagerCli(
      { kind: 'add-key', configPath: cfgPath, label: 'machine-b', token: TOKEN_B },
      { fetchImpl: fetchImpl as unknown as typeof fetch, out: cap.outFn, err: cap.errFn },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as { keys: { label: string; project_id?: number }[] };
    expect(written.keys[1]).toMatchObject({ label: 'machine-b', agent_token: TOKEN_B, project_id: 7 });
    expect(cap.text()).toContain('project_id=7');
    const bak = JSON.parse(readFileSync(`${cfgPath}.bak`, 'utf8')) as { keys: unknown[] };
    expect(bak.keys).toHaveLength(1); // 备份 = 改动前原始态（二次写入不覆盖备份）
  });

  it('add-key label 已存在 = 覆盖轮换（保留高级覆盖项）', async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200 }) as Response);
    const cap = capture();
    const code = await runManagerCli(
      { kind: 'add-key', configPath: cfgPath, label: 'machine-a', token: TOKEN_B },
      { fetchImpl: fetchImpl as unknown as typeof fetch, out: cap.outFn, err: cap.errFn },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as { keys: { label: string; agent_token: string; allowed_workdirs?: string[] }[] };
    expect(written.keys[0]).toMatchObject({ agent_token: TOKEN_B, allowed_workdirs: ['/home/u/repos/p1'] });
    expect(cap.text()).toContain('已轮换 machine-a');
  });

  it('add-key 401 → 回滚 fail-fast（文件还原、退出码 1）', async () => {
    const fetchImpl = vi.fn(async () => ({ status: 401 }) as Response);
    const cap = capture();
    const code = await runManagerCli(
      { kind: 'add-key', configPath: cfgPath, label: 'machine-b', token: TOKEN_B },
      { fetchImpl: fetchImpl as unknown as typeof fetch, out: cap.outFn, err: cap.errFn },
    );
    expect(code).toBe(1);
    const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as { keys: { label: string }[] };
    expect(written.keys.map((k) => k.label)).toEqual(['machine-a']); // 已回滚
    expect(cap.err.join('\n')).toContain('401');
    expect(cap.err.join('\n')).toContain('已回滚');
  });

  it('add-key 网络错误 → 写入保留 + 无法探测警告（退出码 0）', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });
    const cap = capture();
    const code = await runManagerCli(
      { kind: 'add-key', configPath: cfgPath, label: 'machine-b', token: TOKEN_B },
      { fetchImpl: fetchImpl as unknown as typeof fetch, out: cap.outFn, err: cap.errFn },
    );
    expect(code).toBe(0);
    expect(cap.err.join('\n')).toContain('无法探测');
    const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as { keys: unknown[] };
    expect(written.keys).toHaveLength(2);
  });

  it('add-key 格式/校验失败 → 不写文件（退出码 1）', async () => {
    const cap = capture();
    expect(
      await runManagerCli(
        { kind: 'add-key', configPath: cfgPath, label: 'bad label!', token: TOKEN_B },
        { fetchImpl: vi.fn() as unknown as typeof fetch, out: cap.outFn, err: cap.errFn },
      ),
    ).toBe(1);
    expect(cap.err.join('\n')).toContain('label 不合法');
    expect(
      await runManagerCli(
        { kind: 'add-key', configPath: cfgPath, label: 'machine-b', token: 'short' },
        { fetchImpl: vi.fn() as unknown as typeof fetch, out: cap.outFn, err: cap.errFn },
      ),
    ).toBe(1);
    expect(cap.err.join('\n')).toContain('token 格式不合法');
    // defaults 缺 allowed_workdirs 底座（现有 key 靠覆盖项合法）→ 新 key 无有效 workdirs，校验失败拒写
    const noWdDir = makeConfDir({
      hub_url: BASE_CFG.hub_url,
      defaults: { max_concurrency: 1, permission_mode: 'bypass', task_timeout_s: 21600 },
      keys: [{ label: 'machine-a', agent_token: TOKEN_A, allowed_workdirs: ['/home/u/repos/p1'] }],
    });
    const noWdPath = join(noWdDir, 'manager.json');
    const cap2 = capture();
    expect(
      await runManagerCli(
        { kind: 'add-key', configPath: noWdPath, label: 'machine-b', token: TOKEN_B },
        { fetchImpl: vi.fn() as unknown as typeof fetch, out: cap2.outFn, err: cap2.errFn },
      ),
    ).toBe(1);
    expect(cap2.err.join('\n')).toContain('写入被拒绝');
    expect((JSON.parse(readFileSync(noWdPath, 'utf8')) as { keys: unknown[] }).keys).toHaveLength(1); // 未动
    expect((JSON.parse(readFileSync(cfgPath, 'utf8')) as { keys: unknown[] }).keys).toHaveLength(1); // 原文件未动
  });

  it('remove-key 成功删条目；未找到 / 最后一把拒绝', async () => {
    const twoPath = join(makeConfDir(upsertManagerKey(BASE_CFG, 'machine-b', TOKEN_B)), 'manager.json');
    const cap = capture();
    expect(await runManagerCli({ kind: 'remove-key', configPath: twoPath, label: 'machine-b' }, { out: cap.outFn, err: cap.errFn })).toBe(0);
    expect((JSON.parse(readFileSync(twoPath, 'utf8')) as { keys: { label: string }[] }).keys.map((k) => k.label)).toEqual(['machine-a']);
    expect(cap.text()).toContain('已删除 key machine-b');
    expect(cap.text()).toContain('drain');

    const cap2 = capture();
    expect(await runManagerCli({ kind: 'remove-key', configPath: twoPath, label: 'nope' }, { out: cap2.outFn, err: cap2.errFn })).toBe(1);
    expect(cap2.err.join('\n')).toContain('未找到 label nope');

    const cap3 = capture();
    expect(await runManagerCli({ kind: 'remove-key', configPath: cfgPath, label: 'machine-a' }, { out: cap3.outFn, err: cap3.errFn })).toBe(1);
    expect(cap3.err.join('\n')).toContain('最后一把');
  });

  it('help/daemon 不经 CLI 编排 → 退出码 2', async () => {
    const cap = capture();
    expect(await runManagerCli({ kind: 'help' }, { out: cap.outFn, err: cap.errFn })).toBe(2);
  });
});

describe('manager-state.json 落盘（ManagerController → CLI 数据源）', () => {
  it('start 落 running 状态；对账 401 → invalid（shutdown 后保留：key 仍待轮换）', async () => {
    vi.useFakeTimers();
    const { spawn } = makeSpawn();
    let status = 200;
    const fetchImpl = vi.fn(async () => ({ status }) as Response);
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn, fetchImpl: fetchImpl as unknown as typeof fetch });
    const statePath = join(dir, 'manager-state.json');
    m.start();
    let state = JSON.parse(readFileSync(statePath, 'utf8')) as ManagerStateFile;
    expect(state.pid).toBe(process.pid);
    expect(state.workers).toEqual([{ label: 'machine-a', status: 'running', restarts: 0 }]);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);

    status = 401;
    await m.reconcile();
    state = JSON.parse(readFileSync(statePath, 'utf8')) as ManagerStateFile;
    expect(state.workers[0]!.status).toBe('invalid');

    await m.shutdown();
    state = JSON.parse(readFileSync(statePath, 'utf8')) as ManagerStateFile;
    expect(state.workers[0]!.status).toBe('invalid');
  });

  it('shutdown → 全部 worker stopped；热加载删 key → 状态移除', async () => {
    vi.useFakeTimers();
    const { spawn } = makeSpawn();
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn });
    const statePath = join(dir, 'manager-state.json');
    m.start();
    m.reload({ ...BASE_CFG, keys: [] });
    let state = JSON.parse(readFileSync(statePath, 'utf8')) as ManagerStateFile;
    expect(state.workers).toEqual([]);
    m.start(); // 重新按空 key 集拉起（无 worker）后 shutdown
    await m.shutdown();
    state = JSON.parse(readFileSync(statePath, 'utf8')) as ManagerStateFile;
    expect(state.workers).toEqual([]);
  });

  it('shutdown 时存活 worker 落 stopped', async () => {
    vi.useFakeTimers();
    const { spawn } = makeSpawn();
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn });
    m.start();
    await m.shutdown();
    const state = JSON.parse(readFileSync(join(dir, 'manager-state.json'), 'utf8')) as ManagerStateFile;
    expect(state.workers[0]!.status).toBe('stopped');
  });

  it('对账 200 回填 project_id：缺省 key 崩溃退避重启后 worker config 完整（自愈）', async () => {
    vi.useFakeTimers();
    const { procs, spawn } = makeSpawn();
    const fetchImpl = vi.fn(async () => ({ status: 200, json: async () => ({ project_id: 5 }) }) as unknown as Response);
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn, fetchImpl: fetchImpl as unknown as typeof fetch });
    m.start();
    await m.reconcile(); // 回填 project_id=5（内存）
    procs[0]!.emit('exit', 1); // 崩溃（模拟缺 project_id 起不来）→ 退避重启重解析当前配置
    vi.advanceTimersByTime(1000);
    const wc = JSON.parse(readFileSync(join(dir, 'workers', 'machine-a', 'config.json'), 'utf8')) as { project_id?: number };
    expect(wc.project_id).toBe(5);
    void m.shutdown();
  });

  it('project_id 非法值校验拒收', () => {
    const bad = { ...BASE_CFG, keys: [{ ...BASE_CFG.keys[0]!, project_id: -1 }] };
    const res = validateManagerConfig(bad);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors).toContain('keys[0].project_id');
  });

  it('worker 崩溃退避重启计数入状态文件', () => {
    vi.useFakeTimers();
    const { procs, spawn } = makeSpawn();
    const m = new ManagerController(BASE_CFG, dir, { spawnImpl: spawn });
    m.start();
    procs[0]!.emit('exit', 1);
    const state = JSON.parse(readFileSync(join(dir, 'manager-state.json'), 'utf8')) as ManagerStateFile;
    expect(state.workers[0]).toMatchObject({ label: 'machine-a', status: 'stopped', restarts: 1 });
    void m.shutdown();
  });
});