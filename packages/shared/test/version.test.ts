/**
 * Agent 版本比较（docs/agent-upgrade.md §3）：展示形态 x.y.z[+sha]，SHA 仅供排查不参与比较。
 * 比较语义：agent < 基线 → behind；== → latest；> → ahead（本地开发版，不推送防降级）。
 */
import { describe, expect, it } from 'vitest';
import { agentUpgradeStatus, compareVersionCores, parseVersionCore } from '../src/version.js';

describe('parseVersionCore', () => {
  it('纯 semver → 数值三元组', () => {
    expect(parseVersionCore('0.2.0')).toEqual([0, 2, 0]);
    expect(parseVersionCore('1.10.0')).toEqual([1, 10, 0]);
  });

  it('带 +sha 构建元数据 → 剥离后解析（SHA 不参与比较）', () => {
    expect(parseVersionCore('0.2.0+a0ff2ca')).toEqual([0, 2, 0]);
    expect(parseVersionCore('0.2.0+dev')).toEqual([0, 2, 0]);
  });

  it('缺失/畸形 → null', () => {
    expect(parseVersionCore(null)).toBeNull();
    expect(parseVersionCore(undefined)).toBeNull();
    expect(parseVersionCore('')).toBeNull();
    expect(parseVersionCore('0.1')).toBeNull();
    expect(parseVersionCore('v0.2.0')).toBeNull();
    expect(parseVersionCore('abc')).toBeNull();
    expect(parseVersionCore('0.2.0.1')).toBeNull();
  });
});

describe('compareVersionCores', () => {
  it('数值比较（非字典序）：0.10.0 > 0.9.0；1.0.0 > 0.99.99', () => {
    expect(compareVersionCores('0.10.0', '0.9.0')).toBe(1);
    expect(compareVersionCores('0.9.0', '0.10.0')).toBe(-1);
    expect(compareVersionCores('1.0.0', '0.99.99')).toBe(1);
  });

  it('相等 → 0（含 +sha 元数据差异）', () => {
    expect(compareVersionCores('0.2.0', '0.2.0')).toBe(0);
    expect(compareVersionCores('0.2.0+a0ff2ca', '0.2.0')).toBe(0);
    expect(compareVersionCores('0.2.0+aaa', '0.2.0+bbb')).toBe(0);
  });

  it('任一侧畸形/缺失 → null', () => {
    expect(compareVersionCores('0.2.0', 'bad')).toBeNull();
    expect(compareVersionCores(null, '0.2.0')).toBeNull();
    expect(compareVersionCores('0.2.0', undefined)).toBeNull();
  });
});

describe('agentUpgradeStatus', () => {
  it('agent < 基线 → behind', () => {
    expect(agentUpgradeStatus('0.1.0', '0.2.0')).toBe('behind');
    expect(agentUpgradeStatus('0.1.0', '0.2.0+a0ff2ca')).toBe('behind');
    expect(agentUpgradeStatus('0.2.0', '1.0.0')).toBe('behind');
  });

  it('agent == 基线（忽略 +sha）→ latest', () => {
    expect(agentUpgradeStatus('0.2.0', '0.2.0')).toBe('latest');
    expect(agentUpgradeStatus('0.2.0+a0ff2ca', '0.2.0+b1b2c3d')).toBe('latest');
    expect(agentUpgradeStatus('0.2.0', '0.2.0+deadbeef')).toBe('latest');
  });

  it('agent > 基线 → ahead（本地开发版，不推送）', () => {
    expect(agentUpgradeStatus('0.3.0', '0.2.0')).toBe('ahead');
    expect(agentUpgradeStatus('1.0.0', '0.2.0+x')).toBe('ahead');
  });

  it('任一侧缺失/畸形 → unknown（不妄判最新）', () => {
    expect(agentUpgradeStatus(null, '0.2.0')).toBe('unknown');
    expect(agentUpgradeStatus('0.1.0', null)).toBe('unknown');
    expect(agentUpgradeStatus(undefined, undefined)).toBe('unknown');
    expect(agentUpgradeStatus('garbage', '0.2.0')).toBe('unknown');
    expect(agentUpgradeStatus('0.1.0', 'garbage')).toBe('unknown');
  });
});