import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectAgentStatus,
  parseAgentStateFile,
  renderAgentStatus,
  runAgentStatusCommand,
  writeAgentStateFile,
  type AgentStateFile,
} from '../src/agent-status.js';
import type { ManagerConfig, ManagerStateFile } from '../src/manager.js';

/**
 * `taskrelay-agent status` 子命令（T-136）：纯本地判定运行形态——
 * agent-state.json 解析/落盘、Manager 段（复用 manager-cli 渲染）与独立段组合、
 * pid 活性（运行中/已停止）、编排入口退出码。
 */

const DEAD_PID = 4194303; // t132 测试同惯例：超出 pid 空间 → ESRCH

function tmpConfDir(): string {
  return mkdtempSync(join(tmpdir(), 'tr-t136-status-'));
}

function stateFixture(over: Partial<AgentStateFile> = {}): AgentStateFile {
  return {
    pid: process.pid,
    hub_url: 'wss://hub.example.com',
    project_id: 7,
    version: '0.3.26+abc1234',
    updated_at: Date.now(),
    ...over,
  };
}

function managerFixture(): ManagerConfig {
  return {
    hub_url: 'wss://hub.example.com',
    // defaults 必填集（worker validateConfig 必需项校验）：permission_mode + task_timeout_s
    defaults: { allowed_workdirs: ['/srv/p'], max_concurrency: 2, permission_mode: 'dontAsk', task_timeout_s: 60 },
    keys: [{ label: 'w-one', agent_token: 'tr_aaaaaaaaaaaaaaaaaaaaaaaa1', project_id: 7 }],
  };
}

function managerStateFixture(over: Partial<ManagerStateFile> = {}): ManagerStateFile {
  return {
    pid: process.pid,
    updated_at: Date.now(),
    workers: [{ label: 'w-one', status: 'running', restarts: 0 }],
    ...over,
  };
}

describe('parseAgentStateFile', () => {
  it('valid state file round-trips to typed object', () => {
    const parsed = parseAgentStateFile(JSON.stringify(stateFixture()));
    expect(parsed?.pid).toBe(process.pid);
    expect(parsed?.version).toBe('0.3.26+abc1234');
  });

  it('returns null on malformed JSON or missing/wrong-typed keys', () => {
    expect(parseAgentStateFile('not json')).toBeNull();
    expect(parseAgentStateFile(JSON.stringify({ pid: 1 }))).toBeNull();
    expect(parseAgentStateFile(JSON.stringify({ ...stateFixture(), hub_url: 42 }))).toBeNull();
  });
});

describe('writeAgentStateFile', () => {
  it('writes parseable state file (creates parent dirs, best-effort)', () => {
    const dir = tmpConfDir();
    const path = join(dir, 'nested', 'agent-state.json');
    writeAgentStateFile(path, stateFixture({ pid: 123 }));
    expect(parseAgentStateFile(readFileSync(path, 'utf8'))?.pid).toBe(123);
  });

  it('never throws on unwritable target (best-effort semantics)', () => {
    // 确定性失败路径：父级为普通文件 → mkdir ENOTDIR 立即抛错（best-effort 吞掉不上抛）。
    // 勿用 /proc 等伪文件系统路径做「不可写」目标——部分沙箱环境对其 mkdir 会无限挂起
    const dir = tmpConfDir();
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    expect(() => writeAgentStateFile(join(blocker, 'sub', 'agent-state.json'), stateFixture())).not.toThrow();
    expect(() => writeAgentStateFile(join(blocker, 'agent-state.json'), stateFixture())).not.toThrow();
  });
});

describe('renderAgentStatus', () => {
  it('manager section reuses renderManagerStatus: keys list + alive manager', () => {
    const text = renderAgentStatus({
      manager: { kind: 'ok', configPath: '/p/manager.json', cfg: managerFixture(), state: managerStateFixture(), alive: true },
      standalone: { kind: 'absent' },
    });
    expect(text).toContain('TaskRelay Manager 状态');
    expect(text).toContain('w-one');
    expect(text).toContain('tr_aaaa…aaa1'); // maskToken：前 7 + … + 后 4
    expect(text).toContain('运行中');
    expect(text).not.toContain('tr_aaaaaaaaaaaaaaaaaaaaaaaa1'); // 掩码，不出明文
    expect(text).not.toContain('独立 daemon');
  });

  it('manager with dead pid renders stale-state wording', () => {
    const text = renderAgentStatus({
      manager: { kind: 'ok', configPath: '/p', cfg: managerFixture(), state: managerStateFixture({ pid: DEAD_PID }), alive: false },
      standalone: { kind: 'absent' },
    });
    expect(text).toContain('未运行（残留状态文件');
  });

  it('standalone alive section shows pid/hub/project/version', () => {
    const text = renderAgentStatus({
      manager: { kind: 'absent' },
      standalone: { kind: 'ok', statePath: '/p/agent-state.json', state: stateFixture({ pid: 4242 }), alive: true },
    });
    expect(text).toContain('独立 daemon');
    expect(text).toContain('运行中（pid 4242');
    expect(text).toContain('wss://hub.example.com');
    expect(text).toContain('项目 7');
    expect(text).toContain('0.3.26+abc1234');
  });

  it('standalone with dead pid renders 已停止 (acceptance: pid death surfaces stopped)', () => {
    const text = renderAgentStatus({
      manager: { kind: 'absent' },
      standalone: { kind: 'ok', statePath: '/p', state: stateFixture({ pid: DEAD_PID }), alive: false },
    });
    expect(text).toContain('已停止（残留状态文件');
    expect(text).not.toContain('运行中');
  });

  it('both forms present render as two blocks', () => {
    const text = renderAgentStatus({
      manager: { kind: 'ok', configPath: '/p', cfg: managerFixture(), state: managerStateFixture(), alive: true },
      standalone: { kind: 'ok', statePath: '/p/agent-state.json', state: stateFixture(), alive: true },
    });
    expect(text).toContain('TaskRelay Manager 状态');
    expect(text).toContain('独立 daemon');
    expect(text.indexOf('TaskRelay Manager 状态')).toBeLessThan(text.indexOf('独立 daemon'));
  });

  it('error sections surface messages; both absent renders discovery hint', () => {
    const err = renderAgentStatus({
      manager: { kind: 'error', message: '配置校验失败: keys[0]' },
      standalone: { kind: 'error', message: '状态文件不可读' },
    });
    expect(err).toContain('Manager 托管形态');
    expect(err).toContain('配置校验失败');
    expect(err).toContain('状态文件不可读');
    const none = renderAgentStatus({ manager: { kind: 'absent' }, standalone: { kind: 'absent' } });
    expect(none).toContain('本机未发现 Agent 运行形态');
  });
});

describe('collectAgentStatus + runAgentStatusCommand', () => {
  it('empty conf dir → both absent, exit 1 with discovery hint', () => {
    const dir = tmpConfDir();
    const input = collectAgentStatus(dir);
    expect(input.manager.kind).toBe('absent');
    expect(input.standalone.kind).toBe('absent');
    const out: string[] = [];
    expect(runAgentStatusCommand({ confDir: dir, out: (s) => out.push(s) })).toBe(1);
    expect(out.join('\n')).toContain('本机未发现 Agent 运行形态');
  });

  it('standalone daemon alive (own pid in state file) → exit 0, 运行中', () => {
    const dir = tmpConfDir();
    writeFileSync(join(dir, 'agent-state.json'), JSON.stringify(stateFixture()));
    const out: string[] = [];
    expect(runAgentStatusCommand({ confDir: dir, out: (s) => out.push(s) })).toBe(0);
    expect(out.join('\n')).toContain('运行中（pid');
  });

  it('standalone daemon dead pid → exit 0, 已停止', () => {
    const dir = tmpConfDir();
    writeFileSync(join(dir, 'agent-state.json'), JSON.stringify(stateFixture({ pid: DEAD_PID })));
    const out: string[] = [];
    expect(runAgentStatusCommand({ confDir: dir, out: (s) => out.push(s) })).toBe(0);
    expect(out.join('\n')).toContain('已停止');
  });

  it('manager form: manager.json + manager-state.json (alive pid) → key/worker status rendered', () => {
    const dir = tmpConfDir();
    writeFileSync(join(dir, 'manager.json'), JSON.stringify(managerFixture()));
    writeFileSync(join(dir, 'manager-state.json'), JSON.stringify(managerStateFixture()));
    const out: string[] = [];
    expect(runAgentStatusCommand({ confDir: dir, out: (s) => out.push(s) })).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('w-one');
    expect(text).toContain('运行中');
    expect(text).not.toContain('独立 daemon'); // 无 agent-state.json → 不呈现独立段
  });

  it('manager + standalone coexist → both sections in one output', () => {
    const dir = tmpConfDir();
    writeFileSync(join(dir, 'manager.json'), JSON.stringify(managerFixture()));
    writeFileSync(join(dir, 'manager-state.json'), JSON.stringify(managerStateFixture()));
    writeFileSync(join(dir, 'agent-state.json'), JSON.stringify(stateFixture({ pid: DEAD_PID })));
    const out: string[] = [];
    expect(runAgentStatusCommand({ confDir: dir, out: (s) => out.push(s) })).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('TaskRelay Manager 状态');
    expect(text).toContain('已停止');
  });

  it('corrupt manager.json → error section (exit 0 when standalone also present; else rendered error)', () => {
    const dir = tmpConfDir();
    writeFileSync(join(dir, 'manager.json'), '{ not json');
    const out: string[] = [];
    const err: string[] = [];
    expect(runAgentStatusCommand({ confDir: dir, out: (s) => out.push(s), err: (s) => err.push(s) })).toBe(0);
    expect(out.join('\n')).toContain('Manager 托管形态');
  });

  it('corrupt agent-state.json → error section, not a crash', () => {
    const dir = tmpConfDir();
    writeFileSync(join(dir, 'agent-state.json'), 'garbage');
    const out: string[] = [];
    expect(runAgentStatusCommand({ confDir: dir, out: (s) => out.push(s) })).toBe(0);
    expect(out.join('\n')).toContain('状态文件不可读');
  });
});