import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliQuery, resolveClaudeCli } from '../src/cli-executor';
import type { SteerWiring } from '../src/inject-bridge';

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

/* ---------- T-δ 双向 stdin（--input-format=stream-json：注入按回合边界生效） ---------- */

describe('cliQuery 注入通道（T-δ：stream-json 双向 stdin）', () => {
  /** 假 CLI（真实契约近似）：stdin 每 NDJSON user 行开一个新回合——产出 assistant + result；
   *  stdin 保持打开直到 end（进程退出仅发生在 stdin 关闭后——回合边界温和生效的实证） */
  const streamEchoBin = (dir: string, opts: { argvFile?: string; stdinLog?: string }): string =>
    fakeBinary(
      dir,
      [
        `const fs = require('node:fs');`,
        opts.argvFile ? `fs.writeFileSync(${JSON.stringify(opts.argvFile)}, JSON.stringify(process.argv.slice(2)));` : ``,
        `let buf = ''; let n = 0;`,
        `process.stdin.on('data', (d) => {`,
        `  buf += String(d);`,
        `  let i;`,
        `  while ((i = buf.indexOf('\\n')) >= 0) {`,
        `    const line = buf.slice(0, i); buf = buf.slice(i + 1);`,
        `    if (!line.trim()) continue;`,
        opts.stdinLog ? `    fs.appendFileSync(${JSON.stringify(opts.stdinLog)}, line + '\\n');` : ``,
        `    n += 1;`,
        `    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '第' + n + '条已执行' }] } }) + '\\n');`,
        `    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' + n, total_cost_usd: 0.1 }) + '\\n');`,
        `  }`,
        `});`,
        `process.stdin.on('end', () => process.exit(0));`,
      ]
        .filter((l) => l.length > 0)
        .join('\n'),
    );

  it('steer 存在 → argv 加 --input-format=stream-json；初始 prompt 以 NDJSON user 行写入且不关 stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const argvFile = join(dir, 'argv.txt');
    const stdinLog = join(dir, 'stdin.log');
    const bin = streamEchoBin(dir, { argvFile, stdinLog });
    let detachCalls = 0;
    let write: ((c: string) => boolean) | undefined;
    let end: (() => void) | undefined;
    const steer: SteerWiring = {
      onReady: (w, e) => {
        write = w;
        end = e;
      },
      onEnd: () => {
        detachCalls += 1;
      },
    };
    const it = cliQuery({ prompt: '初始任务', cwd: dir, binary: bin, steer })[Symbol.asyncIterator]();
    const r1 = await it.next(); // assistant（第 1 条）
    const r2 = await it.next(); // result ok1
    expect(r1.value).toMatchObject({ type: 'assistant' });
    expect(r2.value).toMatchObject({ type: 'result', subtype: 'success' });
    expect(write).toBeDefined();
    expect(end).toBeDefined();
    const argv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
    expect(argv).toContain('-p');
    expect(argv).toContain('--input-format=stream-json');
    expect(argv).toContain('--output-format=stream-json');
    // 终局收尾（runner 语义）：endInput → stdin.end → 进程退出 → done
    end?.();
    const rDone = await it.next();
    expect(rDone.done).toBe(true);
    expect(detachCalls).toBeGreaterThanOrEqual(1); // 进程退出 → steer.onEnd（桥卸载写入函数；幂等可多次）
    const lines = readFileSync(stdinLog, 'utf8').split('\n').filter((l) => l.trim());
    expect(lines).toEqual([JSON.stringify({ type: 'user', message: { role: 'user', content: '初始任务' } })]);
  });

  it('注入写入 → 同一 CLI 会话第二回合（回合边界温和生效：不打断在跑回合）；内容原样入流（包装在桥层）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const stdinLog = join(dir, 'stdin.log');
    const bin = streamEchoBin(dir, { stdinLog });
    let write: ((c: string) => boolean) | undefined;
    let end: (() => void) | undefined;
    const steer: SteerWiring = {
      onReady: (w, e) => {
        write = w;
        end = e;
      },
      onEnd: () => undefined,
    };
    const it = cliQuery({ prompt: '初始任务', cwd: dir, binary: bin, steer })[Symbol.asyncIterator]();
    const assistant1 = (await it.next()).value as { message: { content: Array<{ type: string; text: string }> } };
    expect(assistant1.message.content[0].text).toBe('第1条已执行');
    await it.next(); // result ok1（runner 侧由 takePendingWrites 判定续跑——非终局）
    expect(write?.('请补充测试覆盖')).toBe(true);
    const assistant2 = (await it.next()).value as { message: { content: Array<{ type: string; text: string }> } };
    expect(assistant2.message.content[0].text).toBe('第2条已执行'); // 注入了第二回合（同一 CLI 会话延续）
    const result2 = (await it.next()).value as { subtype: string; result: string };
    expect(result2).toMatchObject({ subtype: 'success', result: 'ok2' });
    end?.();
    expect((await it.next()).done).toBe(true);
    const lines = readFileSync(stdinLog, 'utf8').split('\n').filter((l) => l.trim());
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(JSON.stringify({ type: 'user', message: { role: 'user', content: '请补充测试覆盖' } }));
  });

  it('stdin 已关闭 → 写入返回 false（EPIPE/销毁场景；桥转持有待下一轮 run 续传）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'));
    const bin = streamEchoBin(dir, {});
    let write: ((c: string) => boolean) | undefined;
    let end: (() => void) | undefined;
    const steer: SteerWiring = {
      onReady: (w, e) => {
        write = w;
        end = e;
      },
      onEnd: () => undefined,
    };
    const it = cliQuery({ prompt: '初始', cwd: dir, binary: bin, steer })[Symbol.asyncIterator]();
    await it.next();
    await it.next();
    end?.();
    await it.next(); // done（进程退出）
    expect(write?.('迟到的注入')).toBe(false);
  });
});