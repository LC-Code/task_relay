/**
 * 发布自检脚本（deploy/release-check.mjs，docs/agent-upgrade.md §3.1）纯函数单测：
 * 触及判定域 / version 解析 / 基线 ref 解析优先级。主流程依赖真实 git，不在单测范围（人工冒烟覆盖）。
 */
import { describe, expect, it } from 'vitest';
import { touchedAgentOrShared, versionFromPkgJson, resolveBaseRef } from '../../../deploy/release-check.mjs';

describe('release-check.mjs', () => {
  it('touchedAgentOrShared：agent/shared 前缀 → true；其余域 → false', () => {
    expect(touchedAgentOrShared(['packages/agent/src/cli.ts'])).toBe(true);
    expect(touchedAgentOrShared(['packages/shared/src/protocol.ts'])).toBe(true);
    expect(touchedAgentOrShared(['packages/agent/package.json'])).toBe(true);
    expect(touchedAgentOrShared(['packages/hub/src/ws/gateway.ts', 'packages/web/src/pages/AgentsPage.tsx'])).toBe(false);
    expect(touchedAgentOrShared(['docs/agent-upgrade.md', 'deploy/Dockerfile.allinone'])).toBe(false);
    expect(touchedAgentOrShared([])).toBe(false);
  });

  it('versionFromPkgJson：正常解析；畸形/缺失 → 空串', () => {
    expect(versionFromPkgJson('{"name":"x","version":"0.2.0"}')).toBe('0.2.0');
    expect(versionFromPkgJson('{broken')).toBe('');
    expect(versionFromPkgJson('{"name":"x"}')).toBe('');
  });

  it('resolveBaseRef 优先级：参数 → RELEASE_BASE → 最近 tag → 空', () => {
    const gitOk = (_c: string, _a: string[], _o: unknown) => ({ status: 0, stdout: 'release-0.1.0\n' });
    const gitFail = (_c: string, _a: string[], _o: unknown) => ({ status: 128, stdout: '' });
    expect(resolveBaseRef(['abc1234'], {}, gitFail)).toBe('abc1234');
    expect(resolveBaseRef([], { RELEASE_BASE: 'def5678' }, gitFail)).toBe('def5678');
    expect(resolveBaseRef([], {}, gitOk)).toBe('release-0.1.0');
    expect(resolveBaseRef([], {}, gitFail)).toBe('');
  });
});