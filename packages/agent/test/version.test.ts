/**
 * 版本真实化（docs/agent-upgrade.md §3）：构建期注入 dist/version.json，展示形态 x.y.z[+sha]。
 * 解析链：dist/version.json（构建产物）→ ../package.json（开发源码模式）→ '0.0.0' 兜底。
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAgentVersion, readVersionInfo } from '../src/version.js';
import { computeVersionInfo, writeVersionFile } from '../scripts/gen-version.mjs';

const dirs: string[] = [];
function fixture(): string {
  const d = mkdtempSync(join(tmpdir(), 'tr-agentver-'));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('readVersionInfo / readAgentVersion', () => {
  it('dist/version.json（含 sha）→ x.y.z+sha', () => {
    const dir = fixture();
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'version.json'), JSON.stringify({ version: '0.2.0', sha: 'a0ff2ca' }));
    expect(readVersionInfo(join(dir, 'dist'))).toEqual({ version: '0.2.0', sha: 'a0ff2ca' });
    expect(readAgentVersion(join(dir, 'dist'))).toBe('0.2.0+a0ff2ca');
  });

  it('dist/version.json（无 sha）→ 纯 x.y.z', () => {
    const dir = fixture();
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'version.json'), JSON.stringify({ version: '0.2.0' }));
    expect(readAgentVersion(join(dir, 'dist'))).toBe('0.2.0');
  });

  it('无 version.json → 回落 ../package.json（开发源码模式/安装树 package.json）', () => {
    const dir = fixture();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@taskrelay/agent', version: '0.2.0' }));
    const dist = join(dir, 'dist');
    mkdirSync(dist);
    expect(readVersionInfo(dist)).toEqual({ version: '0.2.0' });
    expect(readAgentVersion(dist)).toBe('0.2.0');
  });

  it('无 version.json → 安装树根 VERSION（dist 上三级，安装/升级换包落盘）→ hello 上报 x.y.z+sha（根治①）', () => {
    const root = fixture();
    const dist = join(root, 'packages', 'agent', 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(root, 'VERSION'), '0.3.15+c19d379\n');
    writeFileSync(join(root, 'packages', 'agent', 'package.json'), JSON.stringify({ name: '@taskrelay/agent', version: '0.3.15' }));
    expect(readVersionInfo(dist)).toEqual({ version: '0.3.15', sha: 'c19d379' });
    expect(readAgentVersion(dist)).toBe('0.3.15+c19d379'); // hello 带后缀上报（不退化裸核心版本）
  });

  it('version.json 优先于 VERSION；VERSION 畸形 → 跳过回落 package.json', () => {
    const root = fixture();
    const dist = join(root, 'packages', 'agent', 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'version.json'), JSON.stringify({ version: '0.3.16', sha: 'aaa1111' }));
    writeFileSync(join(root, 'VERSION'), '0.3.15+c19d379\n');
    expect(readAgentVersion(dist)).toBe('0.3.16+aaa1111');
    rmSync(join(dist, 'version.json'));
    writeFileSync(join(root, 'VERSION'), 'garbage\n');
    writeFileSync(join(root, 'packages', 'agent', 'package.json'), JSON.stringify({ version: '0.3.15' }));
    expect(readAgentVersion(dist)).toBe('0.3.15');
  });

  it('version.json 损坏 → 回落 package.json；两者皆无 → 0.0.0 兜底', () => {
    const dir = fixture();
    const dist = join(dir, 'dist');
    mkdirSync(dist);
    writeFileSync(join(dist, 'version.json'), '{broken json');
    expect(readVersionInfo(dist)).toBeNull();
    expect(readAgentVersion(dist)).toBe('0.0.0');
  });
});

describe('gen-version.mjs（构建期注入）', () => {
  const fakeSpawn = (status: number, stdout = '') => () => ({ status, stdout });

  it('BUILD_SHA 环境变量优先（docker 构建注入，.dockerignore 排除 .git）', () => {
    const cwd = fixture();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '0.2.0' }));
    const info = computeVersionInfo({ cwd, env: { BUILD_SHA: 'deadbeef' }, spawnImpl: fakeSpawn(1) });
    expect(info).toEqual({ version: '0.2.0', sha: 'deadbeef' });
  });

  it('无 BUILD_SHA → git rev-parse --short HEAD', () => {
    const cwd = fixture();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '0.2.0' }));
    const info = computeVersionInfo({ cwd, env: {}, spawnImpl: fakeSpawn(0, 'a0ff2ca\n') });
    expect(info).toEqual({ version: '0.2.0', sha: 'a0ff2ca' });
  });

  it('BUILD_SHA 空白 / git 失败 / git 空输出 → 省略 sha（展示形态退化为纯 x.y.z）', () => {
    const cwd = fixture();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '0.2.0' }));
    expect(computeVersionInfo({ cwd, env: { BUILD_SHA: '  ' }, spawnImpl: fakeSpawn(1) })).toEqual({ version: '0.2.0' });
    expect(computeVersionInfo({ cwd, env: {}, spawnImpl: fakeSpawn(128) })).toEqual({ version: '0.2.0' });
    expect(computeVersionInfo({ cwd, env: {}, spawnImpl: fakeSpawn(0, ' \n') })).toEqual({ version: '0.2.0' });
  });

  it('writeVersionFile → dist/version.json 落盘（dist 不存在时自建）', () => {
    const cwd = fixture();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '0.2.0' }));
    const info = writeVersionFile(cwd, { version: '0.2.0', sha: 'abc1234' });
    expect(info).toEqual({ version: '0.2.0', sha: 'abc1234' });
    const onDisk = JSON.parse(readFileSync(join(cwd, 'dist', 'version.json'), 'utf8'));
    expect(onDisk).toEqual({ version: '0.2.0', sha: 'abc1234' });
  });
});