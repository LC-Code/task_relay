import { describe, expect, it, vi } from 'vitest';
import { resolveOutcome, parseMarkers } from '@taskrelay/shared';
import { runTask, minimalEnv, type RunnerDeps, type SentFrame } from '../src/runner.js';

/** 假 SDK 消息流 */
function fakeQuery(messages: unknown[], opts: { sessionId?: string } = { sessionId: 'sid-1' }) {
  return async function* query(): AsyncGenerator<unknown> {
    yield { type: 'system', subtype: 'init', session_id: opts.sessionId, model: 'm' };
    for (const m of messages) yield m;
  };
}

const assistantText = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const toolUse = (name: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: { cmd: 'ls' }, id: 'tu-1' }] } });
const resultMsg = (extra: Record<string, unknown> = {}) => ({
  type: 'result', subtype: 'success', session_id: 'sid-1', total_cost_usd: 0.42, num_turns: 3,
  modelUsage: { m: { inputTokens: 10 } }, ...extra,
});

function makeDeps(overrides: Partial<RunnerDeps> = {}): RunnerDeps & { sent: SentFrame[] } {
  const sent: SentFrame[] = [];
  return {
    sent,
    query: fakeQuery([assistantText('doing work'), toolUse('Bash'), resultMsg()]) as unknown as RunnerDeps['query'],
    followups: vi.fn(async () => {}),
    captureChanges: vi.fn(async () => ({ diff: 'diff --git a/x', commits: [{ sha: 'abc1234', message: 'm' }] })),
    now: () => 1_000_000,
    ...overrides,
  };
}

const conn = (deps: { sent: SentFrame[] }) => ({ send: (f: SentFrame) => deps.sent.push(f) });

const assign = {
  task_id: 'T-1',
  prompt: 'do it',
  workdir: '/home/u/proj',
  permission_mode: 'bypass' as const,
  timeout_s: 60,
  max_budget_usd: 2,
};

describe('runTask（SDK 封装：started/事件/标记/complete）', () => {
  it('system/init 即发 started（session_id 早回传）；assistant/tool_use 转事件', async () => {
    const deps = makeDeps();
    await runTask(conn(deps), assign, deps);
    const started = deps.sent.find((f) => f.type === 'started');
    expect(started).toMatchObject({ task_id: 'T-1', session_id: 'sid-1' });
    const types = deps.sent.filter((f) => f.type === 'event_batch').flatMap((f) => (f as { events: Array<{ type: string }> }).events.map((e) => e.type));
    expect(types).toContain('text');
    expect(types).toContain('tool_use');
  });

  it('complete 携带 result/cost/model_usage/num_turns/diff/commits', async () => {
    const deps = makeDeps();
    await runTask(conn(deps), assign, deps);
    const complete = deps.sent.find((f) => f.type === 'complete');
    expect(complete).toMatchObject({ task_id: 'T-1', session_id: 'sid-1', result: 'doing work', cost_usd: 0.42, num_turns: 3 });
    const c = complete as { diff: string; commits: Array<{ sha: string }> };
    expect(c.diff).toContain('diff --git');
    expect(c.commits[0].sha).toBe('abc1234');
  });

  it('最终输出含 ASK → 发 question 帧且不发 complete', async () => {
    const deps = makeDeps({
      query: fakeQuery([assistantText('TASK_RELAY_ASK: 选哪个\nTASK_RELAY_OPTION: A\nTASK_RELAY_OPTION: B'), resultMsg()]) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), assign, deps);
    const q = deps.sent.find((f) => f.type === 'question');
    expect(q).toMatchObject({ task_id: 'T-1', content: '选哪个', options: ['A', 'B'] });
    expect(deps.sent.find((f) => f.type === 'complete')).toBeUndefined();
  });

  it('sdkOptions 透传：skills/plugins/mcpServers 并入 query options 且不覆盖基础字段', async () => {
    let captured: Record<string, unknown> | null = null;
    const deps = makeDeps({
      query: (async function* (options: Record<string, unknown>) {
        captured = options;
        yield { type: 'system', subtype: 'init', session_id: 'sid-1' };
        yield resultMsg();
      }) as unknown as RunnerDeps['query'],
      sdkOptions: {
        skills: 'all',
        plugins: [{ type: 'local', path: '/plugin-dir' }],
        mcpServers: { gw: { command: 'node', args: ['srv.js'] } },
      },
    });
    await runTask(conn(deps), assign, deps);
    expect(captured).toMatchObject({
      skills: 'all',
      plugins: [{ type: 'local', path: '/plugin-dir' }],
      mcpServers: { gw: { command: 'node', args: ['srv.js'] } },
    });
    expect(captured?.permissionMode).toBeDefined();
    expect(captured?.cwd).toBe(assign.workdir);
  });

  it('SPLIT → followups 先于 complete 调用', async () => {
    const order: string[] = [];
    const deps = makeDeps({
      query: fakeQuery([assistantText('TASK_RELAY_SPLIT: sub :: desc'), resultMsg()]) as unknown as RunnerDeps['query'],
      followups: vi.fn(async () => { order.push('followups'); }),
    });
    deps.captureChanges = vi.fn(async () => { order.push('capture'); return { diff: '', commits: [] }; });
    const wrappedConn = { send: (f: SentFrame) => { if (f.type === 'complete') order.push('complete'); deps.sent.push(f); } };
    await runTask(wrappedConn, assign, deps);
    expect(order.indexOf('followups')).toBeLessThan(order.indexOf('complete'));
    expect(deps.followups).toHaveBeenCalledWith('T-1', [{ title: 'sub', description: 'desc' }]);
  });

  it('超时 → abort 后发 fail{timeout}，不等 result', async () => {
    let capturedController: AbortController | undefined;
    const deps = makeDeps({
      query: (async function* (this: unknown, options: { abortController?: AbortController }) {
        capturedController = options.abortController;
        yield { type: 'system', subtype: 'init', session_id: 'sid-1' };
        await new Promise((r) => setTimeout(r, 10_000)); // 挂起直到 abort
        yield resultMsg();
      }) as unknown as RunnerDeps['query'],
      now: () => 0,
    });
    const p = runTask(conn(deps), { ...assign, timeout_s: 0.05 }, deps);
    await p;
    const fail = deps.sent.find((f) => f.type === 'fail');
    expect(fail).toMatchObject({ task_id: 'T-1', reason: 'timeout' });
    expect(deps.sent.find((f) => f.type === 'complete')).toBeUndefined();
    expect(capturedController?.signal.aborted).toBe(true);
  });

  it('执行器抛错 → fail{executor_error}', async () => {
    const deps = makeDeps({
      query: (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sid-1' };
        throw new Error('boom');
      }) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), assign, deps);
    expect(deps.sent.find((f) => f.type === 'fail')).toMatchObject({ reason: 'executor_error' });
  });

  it('最小 env：仅白名单变量（不盲目 spread process.env）', async () => {
    let capturedEnv: Record<string, string> | undefined;
    const deps = makeDeps({
      query: (async function* (this: unknown, options: { env?: Record<string, string> }) {
        capturedEnv = options.env;
        yield { type: 'system', subtype: 'init', session_id: 's' };
        yield resultMsg();
      }) as unknown as RunnerDeps['query'],
    });
    process.env.TASKRELAY_LEAK_TEST = 'should-not-pass';
    await runTask(conn(deps), assign, deps);
    expect(capturedEnv).toBeDefined();
    expect(Object.keys(capturedEnv as Record<string, string>)).not.toContain('TASKRELAY_LEAK_TEST');
    delete process.env.TASKRELAY_LEAK_TEST;
  });
});

describe('resolveOutcome 与 parseMarkers 联动（runner 语义同源）', () => {
  it('ASK 优先于 SPLIT/FILE', () => {
    const m = parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_SPLIT: s :: d\nTASK_RELAY_FILE: /f.png');
    expect(resolveOutcome(m).kind).toBe('ask');
  });
});
describe('FILE 标记产物上传（PRD F5）', () => {
  it('complete 结局的 FILE 触发上传；kind 按扩展名推断', async () => {
    const uploads: Array<{ filePath: string; kind: string }> = [];
    const deps = makeDeps({
      query: fakeQuery([assistantText('TASK_RELAY_FILE: /w/shot.png\nTASK_RELAY_FILE: /w/page.html\n结果'), resultMsg()]) as unknown as RunnerDeps['query'],
      uploadArtifact: async (input) => {
        uploads.push({ filePath: input.filePath, kind: input.kind });
        return { ok: true };
      },
    });
    await runTask(conn(deps), assign, deps);
    expect(uploads).toEqual([
      { filePath: '/w/shot.png', kind: 'screenshot' },
      { filePath: '/w/page.html', kind: 'html' },
    ]);
    expect(deps.sent.find((f) => f.type === 'complete')).toBeTruthy();
  });

  it('上传失败不阻断 complete，记 error 事件', async () => {
    const deps = makeDeps({
      query: fakeQuery([assistantText('TASK_RELAY_FILE: /w/x.png\n结果'), resultMsg()]) as unknown as RunnerDeps['query'],
      uploadArtifact: async () => ({ ok: false, code: 'quota_exceeded' }),
    });
    await runTask(conn(deps), assign, deps);
    const events = deps.sent.filter((f) => f.type === 'event_batch').flatMap((f) => (f as { events: Array<{ type: string; payload: Record<string, unknown> }> }).events);
    expect(events.some((e) => e.type === 'status' && (e.payload as { phase?: string }).phase === 'artifact_upload_failed')).toBe(true);
    expect(deps.sent.find((f) => f.type === 'complete')).toBeTruthy();
  });
  it('auto_commit_push=false → 不调 commitAndPush（脏工作区不被吞进提交）', async () => {
    const commitAndPush = vi.fn(async () => ({ ok: true, sha: 'abc' }));
    const deps = makeDeps({
      captureChanges: vi.fn(async () => ({ diff: '', commits: [] })),
      commitAndPush: commitAndPush as unknown as RunnerDeps['commitAndPush'],
    });
    await runTask(conn(deps), { ...assign, auto_commit_push: false }, deps);
    expect(commitAndPush).not.toHaveBeenCalled();
  });

  it('auto_commit_push 缺省/true → 调 commitAndPush（legacy 行为保持）', async () => {
    // captureChanges 空 commits 才会走 commitAndPush 兜底分支
    const emptyChanges = { captureChanges: vi.fn(async () => ({ diff: '', commits: [] })) };
    const commitAndPush = vi.fn(async () => ({ ok: true, sha: 'abc' }));
    const deps = makeDeps({ ...emptyChanges, commitAndPush: commitAndPush as unknown as RunnerDeps['commitAndPush'] });
    await runTask(conn(deps), assign, deps);
    expect(commitAndPush).toHaveBeenCalledTimes(1);
    const deps2 = makeDeps({ ...emptyChanges, commitAndPush: commitAndPush as unknown as RunnerDeps['commitAndPush'] });
    await runTask(conn(deps2), { ...assign, auto_commit_push: true }, deps2);
    expect(commitAndPush).toHaveBeenCalledTimes(2);
  });
  it('minimalEnv 白名单：认证变量（网关/官方/云厂商）透传，无关秘密不外泄', () => {
    const saved = { ...process.env };
    try {
      process.env.ANTHROPIC_AUTH_TOKEN = 'tok-gw';
      process.env.ANTHROPIC_BASE_URL = 'https://gw.example.com';
      process.env.ANTHROPIC_API_KEY = 'sk-ant';
      process.env.PATH = '/usr/bin';
      process.env.HOME = '/home/u';
      process.env.GIT_CREDENTIALS = 'secret';
      const env = minimalEnv();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('tok-gw');
      expect(env.ANTHROPIC_BASE_URL).toBe('https://gw.example.com');
      expect(env.ANTHROPIC_API_KEY).toBe('sk-ant');
      expect(env.PATH).toBe('/usr/bin');
      expect(env.HOME).toBe('/home/u');
      expect(env.GIT_CREDENTIALS).toBeUndefined();
    } finally {
      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
