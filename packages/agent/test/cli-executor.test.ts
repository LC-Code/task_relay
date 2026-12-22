import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliQuery, resolveClaudeCli } from '../src/cli-executor';

function fakeBinary(dir: string, body: string, name = 'fake-claude'): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/usr/bin/env node\n${body}`);
  chmodSync(bin, 0o755);
  return bin;
}

const NDJSON = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-9' }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }),
  JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0.1 }),
].join('\n');

async function collect(gen: AsyncGenerator<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const m of gen) out.push(m);
  return out;
}

describe('cliQuery（直接 CLI 执行器）', () => {
  it('NDJSON 逐行映射为 SDK 同形消息（init/assistant/result 顺序保持）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const bin = fakeBinary(dir, `console.log(${JSON.stringify(NDJSON)});`);
    const msgs = await collect(cliQuery({ prompt: 'p', cwd: dir, binary: bin }));
    expect(msgs).toHaveLength(3);
    expect((msgs[0] as { subtype: string }).subtype).toBe('init');
    expect((msgs[2] as { type: string; subtype: string }).type).toBe('result');
  });

  it('旗标透传：resume/budget/allow-skip/partial/settings 进入 argv', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const argsFile = join(dir, 'argv.txt');
    const bin = fakeBinary(
      dir,
      `require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2))); console.log(${JSON.stringify(NDJSON)});`,
    );
    await collect(
      cliQuery({
        prompt: 'p',
        cwd: dir,
        binary: bin,
        resume: 'sid-1',
        maxBudgetUsd: 5,
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        settingsPath: '/x/settings.json',
        plugins: ['/p1', '/p2'],
        mcpConfigPath: '/m.json',
        extraArgs: ['--foo'],
      }),
    );
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(argv).toContain('--resume');
    expect(argv).toContain('sid-1');
    expect(argv).toContain('--max-budget-usd');
    expect(argv).toContain('5');
    expect(argv).toContain('--dangerously-skip-permissions');
    expect(argv).toContain('--include-partial-messages');
    expect(argv).toContain('--settings');
    expect(argv).toContain('--output-format=stream-json');
    expect(argv).toContain('--verbose');
    expect(argv).toContain('--plugin-dir');
    expect(argv).toContain('/p1');
    expect(argv).toContain('/p2');
    expect(argv).toContain('--mcp-config');
    expect(argv).toContain('/m.json');
    expect(argv).toContain('--foo');
  });

  it('预算缺省（默认不限）：不传 --max-budget-usd', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const argsFile = join(dir, 'argv.txt');
    const bin = fakeBinary(
      dir,
      `require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2))); console.log(${JSON.stringify(NDJSON)});`,
    );
    await collect(cliQuery({ prompt: 'p', cwd: dir, binary: bin }));
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(argv).not.toContain('--max-budget-usd');
  });

  it('disallowedTools → --disallowedTools 逐个工具名进入 argv', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const argsFile = join(dir, 'argv.txt');
    const bin = fakeBinary(
      dir,
      `require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2))); console.log(${JSON.stringify(NDJSON)});`,
    );
    await collect(
      cliQuery({ prompt: 'p', cwd: dir, binary: bin, disallowedTools: ['Bash', 'Edit', 'Write'] }),
    );
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    const at = argv.indexOf('--disallowedTools');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(argv.slice(at + 1, at + 4)).toEqual(['Bash', 'Edit', 'Write']);
  });

  it('bypass 旗标与 disallowedTools 并存（deny 优先于权限模式）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const argsFile = join(dir, 'argv.txt');
    const bin = fakeBinary(
      dir,
      `require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2))); console.log(${JSON.stringify(NDJSON)});`,
    );
    await collect(
      cliQuery({
        prompt: 'p',
        cwd: dir,
        binary: bin,
        allowDangerouslySkipPermissions: true,
        disallowedTools: ['Bash'],
      }),
    );
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(argv).toContain('--dangerously-skip-permissions');
    expect(argv).toContain('--disallowedTools');
  });

  it('disallowedTools 缺省/空数组 → 不传旗标（任务通道零影响）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const argsFile = join(dir, 'argv.txt');
    const bin = fakeBinary(
      dir,
      `require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2))); console.log(${JSON.stringify(NDJSON)});`,
    );
    await collect(cliQuery({ prompt: 'p', cwd: dir, binary: bin, disallowedTools: [] }));
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(argv).not.toContain('--disallowedTools');
  });

  it('非零退出且无 result → 抛错带 stderr 尾部（可诊断）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const bin = fakeBinary(dir, `console.error('boom-auth'); process.exit(1);`);
    await expect(collect(cliQuery({ prompt: 'p', cwd: dir, binary: bin }))).rejects.toThrow(/boom-auth/);
  });

  it('零退出但无 result → 抛错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const bin = fakeBinary(dir, `console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' }));`);
    await expect(collect(cliQuery({ prompt: 'p', cwd: dir, binary: bin }))).rejects.toThrow(/without result/);
  });

  it('abortController abort → 子进程被终止', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const bin = fakeBinary(dir, `setTimeout(() => { console.log(${JSON.stringify(NDJSON)}); }, 5000);`);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    await expect(collect(cliQuery({ prompt: 'p', cwd: dir, binary: bin, abortController: controller }))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe('resolveClaudeCli', () => {
  it('配置路径优先；缺省回退捆绑二进制或 claude', () => {
    expect(resolveClaudeCli('/nonexistent/x')).toBe('/nonexistent/x');
    const fallback = resolveClaudeCli();
    expect(typeof fallback).toBe('string');
  });
});