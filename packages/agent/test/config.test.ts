import { describe, expect, it } from 'vitest';
import {
  assertWorkdirAllowed,
  loadConfig,
  segmentAwareContains,
  validateConfig,
} from '../src/config.js';

describe('segmentAwareContains（段感知白名单，security H2）', () => {
  it('根目录自身与子目录允许；兄弟目录/穿越拒绝', () => {
    expect(segmentAwareContains('/home/lc/workspace', '/home/lc/workspace')).toBe(true);
    expect(segmentAwareContains('/home/lc/workspace', '/home/lc/workspace/proj')).toBe(true);
    expect(segmentAwareContains('/home/lc/workspace', '/home/lc/workspace-backup')).toBe(false);
    expect(segmentAwareContains('/home/lc/workspace', '/home/lc/workspace_secrets')).toBe(false);
    expect(segmentAwareContains('/home/lc/workspace', '/home/lc/other')).toBe(false);
    expect(segmentAwareContains('/home/lc/workspace', '/home/lc')).toBe(false);
  });

  it('根带尾斜杠仍正确', () => {
    expect(segmentAwareContains('/home/lc/workspace/', '/home/lc/workspace/proj')).toBe(true);
    expect(segmentAwareContains('/home/lc/workspace/', '/home/lc/workspace-x')).toBe(false);
  });
});

describe('assertWorkdirAllowed', () => {
  it('允许清单内路径；清单外抛错', () => {
    expect(() => assertWorkdirAllowed('/home/lc/workspace/proj', ['/home/lc/workspace'])).not.toThrow();
    expect(() => assertWorkdirAllowed('/etc/passwd', ['/home/lc/workspace'])).toThrow('workdir_not_allowed');
  });

  it('空清单拒绝一切', () => {
    expect(() => assertWorkdirAllowed('/home/lc/workspace', [])).toThrow('workdir_not_allowed');
  });
});

describe('validateConfig / loadConfig', () => {
  const base = {
    hub_url: 'wss://hub.example.com',
    agent_token: 'tr_abcdefghijklmnopqrstuv',
    project_id: 1,
    allowed_workdirs: ['/home/lc/workspace'],
    max_concurrency: 1,
    permission_mode: 'bypass',
    task_timeout_s: 3600,
    max_budget_usd: 5,
  };

  it('合法配置通过；缺字段/非法枚举/非 wss/wss 白名单外拒绝', () => {
    expect(validateConfig(base).ok).toBe(true);
    expect(validateConfig({ ...base, hub_url: 'http://x' }).ok).toBe(false);
    expect(validateConfig({ ...base, hub_url: 'ws://192.168.1.5' }).ok).toBe(false); // 非 loopback 禁 ws://
    expect(validateConfig({ ...base, hub_url: 'ws://localhost:8080' }).ok).toBe(true); // loopback 允许（开发）
    expect(validateConfig({ ...base, permission_mode: 'root' }).ok).toBe(false);
    expect(validateConfig({ ...base, agent_token: 'xx' }).ok).toBe(false);
    expect(validateConfig({ ...base, allowed_workdirs: [] }).ok).toBe(false);
    expect(validateConfig({ ...base, max_concurrency: 0 }).ok).toBe(false);
    expect(validateConfig({ ...base, max_concurrency: 99 }).ok).toBe(false);
  });

  it('max_budget_usd 可选：缺省 = 不限预算；显式值须为正数', () => {
    const noBudget = { ...base } as Record<string, unknown>;
    delete noBudget.max_budget_usd;
    const ok = validateConfig(noBudget);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.config.max_budget_usd).toBeUndefined();

    expect(validateConfig({ ...base, max_budget_usd: 0 }).ok).toBe(false);
    expect(validateConfig({ ...base, max_budget_usd: -1 }).ok).toBe(false);
    expect(validateConfig({ ...base, max_budget_usd: '5' }).ok).toBe(false);

    const withBudget = validateConfig({ ...base, max_budget_usd: 12 });
    expect(withBudget.ok).toBe(true);
    if (withBudget.ok) expect(withBudget.config.max_budget_usd).toBe(12);
  });

  it('attach_cache_max_mb 可选（T-113 LRU 阈值）：缺省 undefined；显式值须为正数', () => {
    const ok = validateConfig(base);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.config.attach_cache_max_mb).toBeUndefined();
    expect(validateConfig({ ...base, attach_cache_max_mb: 200 }).ok).toBe(true);
    expect(validateConfig({ ...base, attach_cache_max_mb: 0 }).ok).toBe(false);
    expect(validateConfig({ ...base, attach_cache_max_mb: -5 }).ok).toBe(false);
    expect(validateConfig({ ...base, attach_cache_max_mb: '200' }).ok).toBe(false);
    // 有限性校验：NaN/Infinity 拒绝（NaN 会使 LRU 逐出恒真删光 entry；Infinity 永不清理）
    expect(validateConfig({ ...base, attach_cache_max_mb: NaN }).ok).toBe(false);
    expect(validateConfig({ ...base, attach_cache_max_mb: Infinity }).ok).toBe(false);
  });

  it('claude_skills/claude_plugins/claude_mcp 透传与校验', () => {
    const ok = validateConfig({
      ...base,
      claude_skills: 'all',
      claude_plugins: ['/plugin-dir'],
      claude_mcp: { gw: { command: 'node' } },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config.claude_skills).toBe('all');
      expect(ok.config.claude_plugins).toEqual(['/plugin-dir']);
      expect(ok.config.claude_mcp).toEqual({ gw: { command: 'node' } });
    }
    expect(validateConfig({ ...base, claude_skills: 'nope' }).ok).toBe(false);
    expect(validateConfig({ ...base, claude_plugins: ['ok', ''] }).ok).toBe(false);
    expect(validateConfig({ ...base, claude_mcp: [] }).ok).toBe(false);
  });

  it('claude_executable/claude_extra_args 透传与校验（本地 CLI 指向）', () => {
    const ok = validateConfig({ ...base, claude_executable: '/usr/local/bin/claude', claude_extra_args: ['--settings', '/x.json'] });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config.claude_executable).toBe('/usr/local/bin/claude');
      expect(ok.config.claude_extra_args).toEqual(['--settings', '/x.json']);
    }
    expect(validateConfig({ ...base, claude_executable: '' }).ok).toBe(false);
    expect(validateConfig({ ...base, claude_extra_args: ['ok', 3] as unknown as string[] }).ok).toBe(false);
  });

  it('bypass 模式必须非 root（isRoot 注入）', () => {
    expect(validateConfig({ ...base, permission_mode: 'bypass' }, { isRoot: true }).ok).toBe(false);
    expect(validateConfig({ ...base, permission_mode: 'dontAsk' }, { isRoot: true }).ok).toBe(true);
  });

  it('loadConfig 从文件读取并校验', () => {
    const { mkdtempSync, writeFileSync } = require('node:fs') as typeof import('node:fs');
    const { tmpdir } = require('node:os') as typeof import('node:os');
    const { join } = require('node:path') as typeof import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'tr-cfg-'));
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify(base));
    const res = loadConfig(file);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.config.hub_url).toBe('wss://hub.example.com');
    expect(loadConfig(join(dir, 'missing.json')).ok).toBe(false);
    writeFileSync(file, '{bad json');
    expect(loadConfig(file).ok).toBe(false);
  });
});