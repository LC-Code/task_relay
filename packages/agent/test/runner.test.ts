import { describe, expect, it, vi } from 'vitest';
import { resolveOutcome, parseMarkers } from '@taskrelay/shared';
import { runTask, inferArtifactKind, truncateUtf8, type RunnerDeps, type SentFrame } from '../src/runner.js';
import { TaskInjectBridge, type SteerWiring } from '../src/inject-bridge.js';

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

  it('tool_use 事件携带 target：从 input 已知键提取（cmd → ls）', async () => {
    const deps = makeDeps();
    await runTask(conn(deps), assign, deps);
    const events = deps.sent
      .filter((f) => f.type === 'event_batch')
      .flatMap((f) => (f as { events: Array<{ type: string; payload: Record<string, unknown> }> }).events);
    const tu = events.find((e) => e.type === 'tool_use');
    expect(tu?.payload).toMatchObject({ tool: 'Bash', target: 'ls', tool_use_id: 'tu-1' });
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
    // T-73 复盘：超时 fail 必带人话 detail（上限/实际运行/事件数），hub 落 error 供 UI 展示
    expect(String(fail?.detail)).toContain('timeout=0s');
    expect(String(fail?.detail)).toContain('已发');
    expect(String(fail?.detail)).toContain('接续任务');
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

  it('query 选项携带 assign.prompt（回归：缺 prompt 时 CLI 子进程空输入秒死）', async () => {
    let captured: Record<string, unknown> | null = null;
    const deps = makeDeps({
      query: (async function* (options: Record<string, unknown>) {
        captured = options;
        yield { type: 'system', subtype: 'init', session_id: 's' };
        yield resultMsg();
      }) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), { ...assign, prompt: 'DO THE THING' }, deps);
    expect(captured?.prompt).toBe('DO THE THING');
  });

  it('不传 env 选项（子进程继承 daemon 环境；SDK env 替换语义在 systemd 上下文破坏认证）', async () => {
    let capturedOptions: Record<string, unknown> | null = null;
    const deps = makeDeps({
      query: (async function* (options: Record<string, unknown>) {
        capturedOptions = options;
        yield { type: 'system', subtype: 'init', session_id: 's' };
        yield resultMsg();
      }) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), assign, deps);
    expect(capturedOptions).not.toHaveProperty('env');
  });
});

describe('基线快照接线（成果对版修复：执行前基线 → 执行后基线裁定）', () => {
  it('captureBaseline 先于 query 执行，其结果传给 captureChanges', async () => {
    const order: string[] = [];
    const deps = makeDeps({
      query: (async function* () {
        order.push('query');
        yield { type: 'system', subtype: 'init', session_id: 'sid-1' };
        yield resultMsg();
      }) as unknown as RunnerDeps['query'],
      captureBaseline: vi.fn(async () => {
        order.push('baseline');
        return 'tree-sha-1';
      }),
      captureChanges: vi.fn(async () => {
        order.push('capture');
        return { diff: '', commits: [] };
      }),
    });
    await runTask(conn(deps), assign, deps);
    expect(order).toEqual(['baseline', 'query', 'capture']);
    expect(deps.captureChanges).toHaveBeenCalledWith(assign.workdir, 'tree-sha-1');
    expect(deps.sent.find((f) => f.type === 'complete')).toBeTruthy();
  });

  it('无 captureBaseline 依赖 → captureChanges 收 null（legacy 裁定回退）', async () => {
    const deps = makeDeps({ captureChanges: vi.fn(async () => ({ diff: '', commits: [] })) });
    await runTask(conn(deps), assign, deps);
    expect(deps.captureChanges).toHaveBeenCalledWith(assign.workdir, null);
  });

  it('captureBaseline 抛错 → 不阻断执行，降级 null 基线仍落 complete', async () => {
    const deps = makeDeps({
      captureBaseline: vi.fn(async () => {
        throw new Error('git gone');
      }),
      captureChanges: vi.fn(async () => ({ diff: '', commits: [] })),
    });
    await runTask(conn(deps), assign, deps);
    expect(deps.captureChanges).toHaveBeenCalledWith(assign.workdir, null);
    expect(deps.sent.find((f) => f.type === 'complete')).toBeTruthy();
    expect(deps.sent.find((f) => f.type === 'fail')).toBeUndefined();
  });
});

describe('inferArtifactKind（FILE 标记 kind 推断）', () => {
  it('screenshots 目录图 → effect（含 Windows 分隔符/大写扩展名）；其余图 → screenshot', () => {
    expect(inferArtifactKind('/w/.taskrelay/screenshots/a.png')).toBe('effect');
    expect(inferArtifactKind('W:\\proj\\.taskrelay\\screenshots\\A.PNG')).toBe('effect');
    expect(inferArtifactKind('/w/a.png')).toBe('screenshot');
    expect(inferArtifactKind('/w/a.JPEG')).toBe('screenshot');
    expect(inferArtifactKind('/w/a.gif')).toBe('screenshot');
    expect(inferArtifactKind('/w/a.webp')).toBe('screenshot');
  });

  it('html/htm → html；其余 → document', () => {
    expect(inferArtifactKind('/w/page.html')).toBe('html');
    expect(inferArtifactKind('/w/page.HTM')).toBe('html');
    expect(inferArtifactKind('/w/doc.pdf')).toBe('document');
    expect(inferArtifactKind('/w/report.md')).toBe('document');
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

  it('.taskrelay/screenshots/ 下图片 → kind=effect（可视化验收效果图）；其余路径图片仍 screenshot', async () => {
    const uploads: Array<{ filePath: string; kind: string }> = [];
    const deps = makeDeps({
      query: fakeQuery([
        assistantText('TASK_RELAY_FILE: /w/.taskrelay/screenshots/ui.png\nTASK_RELAY_FILE: /w/design.png\n结果'),
        resultMsg(),
      ]) as unknown as RunnerDeps['query'],
      uploadArtifact: async (input) => {
        uploads.push({ filePath: input.filePath, kind: input.kind });
        return { ok: true };
      },
    });
    await runTask(conn(deps), assign, deps);
    expect(uploads).toEqual([
      { filePath: '/w/.taskrelay/screenshots/ui.png', kind: 'effect' },
      { filePath: '/w/design.png', kind: 'screenshot' },
    ]);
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

  it('commitAndPush 失败 → status 事件 auto_commit_failed 携 reason + daemon 日志 + complete 无 commits', async () => {
    // Arrange：脏工作区（diff 非空、无既有 commits）触发兜底提交，git 报错（如 index.lock 竞争）
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const commitAndPush = vi.fn(async () => ({ ok: false, reason: 'fatal: Unable to create index.lock: File exists' }));
    const deps = makeDeps({
      captureChanges: vi.fn(async () => ({ diff: 'diff --git a/x', commits: [] })),
      commitAndPush: commitAndPush as unknown as RunnerDeps['commitAndPush'],
    });
    try {
      // Act
      await runTask(conn(deps), assign, deps);
      // Assert：失败可见——线程 status 事件（web 进度流渲染 text）+ daemon stderr 日志
      const events = deps.sent.filter((f) => f.type === 'event_batch').flatMap((f) => (f as { events: Array<{ type: string; payload: Record<string, unknown> }> }).events);
      const failEv = events.find((e) => e.type === 'status' && (e.payload as { phase?: string }).phase === 'auto_commit_failed');
      expect(failEv).toBeTruthy();
      expect((failEv?.payload as { reason?: string }).reason).toContain('index.lock');
      expect(typeof (failEv?.payload as { text?: string }).text).toBe('string');
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[taskrelay-agent] auto commit/push failed (T-1)'));
      // Assert：失败不阻断任务终态——complete 仍发出且不带 commits
      const complete = deps.sent.find((f) => f.type === 'complete') as { commits?: unknown[] } | undefined;
      expect(complete).toBeTruthy();
      expect(complete?.commits).toBeUndefined();
    } finally {
      logSpy.mockRestore();
    }
  });

  it('commitAndPush 成功 → 无 auto_commit_failed 事件，complete 带 sha（回归）', async () => {
    // Arrange
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const commitAndPush = vi.fn(async () => ({ ok: true, sha: 'deadbeef' }));
    const deps = makeDeps({
      captureChanges: vi.fn(async () => ({ diff: '', commits: [] })),
      commitAndPush: commitAndPush as unknown as RunnerDeps['commitAndPush'],
    });
    try {
      // Act
      await runTask(conn(deps), assign, deps);
      // Assert
      const events = deps.sent.filter((f) => f.type === 'event_batch').flatMap((f) => (f as { events: Array<{ type: string; payload: Record<string, unknown> }> }).events);
      expect(events.some((e) => (e.payload as { phase?: string }).phase === 'auto_commit_failed')).toBe(false);
      expect(logSpy).not.toHaveBeenCalled();
      const complete = deps.sent.find((f) => f.type === 'complete') as { commits?: Array<{ sha: string }> } | undefined;
      expect(complete?.commits?.[0]?.sha).toBe('deadbeef');
    } finally {
      logSpy.mockRestore();
    }
  });
});

/* ---------- 伴随会话进度回传（T-γ：CHAT_PROGRESS 标记行 → chat_progress 帧） ---------- */

describe('chat_progress 伴随会话回传（T-γ）', () => {
  const progressFrames = (sent: SentFrame[]) => sent.filter((f) => f.type === 'chat_progress');

  it('assign.chat_id 存在 → init 即发 started 进度帧（milestone=started）；标记行里程碑先于 complete 帧逐条回传', async () => {
    const deps = makeDeps({
      query: fakeQuery([
        assistantText('CHAT_PROGRESS: 探索完成：已定位相关文件\nCHAT_PROGRESS: 实现完成：改动已落盘'),
        resultMsg(),
      ]) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), { ...assign, chat_id: 9 }, deps);
    const frames = progressFrames(deps.sent);
    // 1 条 started（固定事件）+ 2 条里程碑（去重后）——顺序：started 在前、里程碑先于 complete
    expect(frames).toHaveLength(3);
    expect(frames[0]).toMatchObject({ chat_id: 9, task_id: 'T-1', content: expect.stringContaining('已开始执行'), milestone: 'started' });
    expect(frames[1]).toMatchObject({ chat_id: 9, task_id: 'T-1', content: '探索完成：已定位相关文件' });
    expect(frames[2]).toMatchObject({ chat_id: 9, task_id: 'T-1', content: '实现完成：改动已落盘' });
    expect((frames[1] as { milestone?: string }).milestone).toBeUndefined(); // 内容里程碑不带枚举（agent 自述）
    const completeIdx = deps.sent.findIndex((f) => f.type === 'complete');
    expect(completeIdx).toBeGreaterThan(-1);
    expect(deps.sent.indexOf(frames[2] as SentFrame)).toBeLessThan(completeIdx); // 里程碑先于 complete 帧（任务存活期）
  });

  it('围栏内的 CHAT_PROGRESS 不回传（假阳防护）；重复行去重', async () => {
    const deps = makeDeps({
      query: fakeQuery([
        assistantText('\u8d28\u7ea6\n```\nCHAT_PROGRESS: \u56f4\u680f\u5185\u5047\u9633\n```\nCHAT_PROGRESS: \u6d4b\u8bd5\u901a\u8fc7\nCHAT_PROGRESS: \u6d4b\u8bd5\u901a\u8fc7\n\u7ed3\u679c'),
        resultMsg(),
      ]) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), { ...assign, chat_id: 4 }, deps);
    const frames = progressFrames(deps.sent);
    expect(frames).toHaveLength(2); // started + 1 条去重里程碑（围栏内忽略）
    expect(frames[1]).toMatchObject({ content: '\u6d4b\u8bd5\u901a\u8fc7' });
  });

  it('ask 结局同样回传里程碑（进度不因结局作废；先于 question 帧）', async () => {
    const deps = makeDeps({
      query: fakeQuery([
        assistantText('CHAT_PROGRESS: 方案定稿：两个候选\nTASK_RELAY_ASK: \u9009\u54ea\u4e2a'),
        resultMsg(),
      ]) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), { ...assign, chat_id: 7 }, deps);
    const frames = progressFrames(deps.sent);
    expect(frames.map((f) => f.content)).toContain('方案定稿：两个候选');
    const qIdx = deps.sent.findIndex((f) => f.type === 'question');
    expect(deps.sent.indexOf(frames[1] as SentFrame)).toBeLessThan(qIdx);
  });

  it('未绑定任务（无 chat_id）→ 全程零 chat_progress 帧', async () => {
    const deps = makeDeps({
      query: fakeQuery([assistantText('CHAT_PROGRESS: \u4e0d\u56de\u4f20'), resultMsg()]) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), assign, deps); // assign 无 chat_id
    expect(progressFrames(deps.sent)).toHaveLength(0);
    expect(deps.sent.find((f) => f.type === 'complete')).toBeTruthy();
  });

  it('标记行不改变结局判定：含 CHAT_PROGRESS 无 FILE/SPLIT → plain 仍落 complete', async () => {
    const deps = makeDeps({
      query: fakeQuery([assistantText('CHAT_PROGRESS: \u7eaf\u8fdb\u5ea6\u4e0d\u5f71\u54cd\u7ed3\u5c40'), resultMsg()]) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), { ...assign, chat_id: 5 }, deps);
    expect(deps.sent.find((f) => f.type === 'complete')).toBeTruthy();
    expect(resolveOutcome(parseMarkers('CHAT_PROGRESS: \u7eaf\u8fdb\u5ea6')).kind).toBe('plain');
  });
});

/* ---------- 执行中指令注入（T-δ：注入桥 → steer 接线 → 回合边界判定） ---------- */

describe('runTask 注入接线（T-δ：injector → steer → 回合边界）', () => {
  interface InjectAcks {
    item: { messageId: number; content: string };
    state: 'queued' | 'injected' | 'dropped';
  }

  /** 假执行器（cli/sdk 同形契约）：steer.onReady 对接桥（stdin 写入函数登记）；
   *  offerUntilResult = 在首个 result 前注入一条（模拟 hub 在回合进行中下发 task_inject），
   *  第二个 result 为终局（无新写入 → runner 收尾 endInput + complete）。 */
  const injectableQuery = (ctx: {
    bridge: TaskInjectBridge;
    acks: InjectAcks[];
    writes: string[];
    ended: number;
    seenOptions: Array<Record<string, unknown>>;
  }) =>
    async function* query(options: Record<string, unknown>): AsyncGenerator<unknown> {
      ctx.seenOptions.push(options);
      const steer = (options as { steer?: SteerWiring }).steer;
      // 执行器 stdin 就绪：登记写入/收尾（对接桥 attach——真实路径与 cli-executor 同形）
      steer?.onReady(
        (content) => {
          ctx.writes.push(content);
          return true;
        },
        () => {
          ctx.ended += 1;
        },
      );
      yield { type: 'system', subtype: 'init', session_id: 'sid-1', model: 'm' };
      yield assistantText('第一回合：完成主体改动');
      // 回合进行中（首个 result 尚未产出）：hub 确认注入 → 桥即写 stdin（CLI 按回合边界排队生效）
      ctx.bridge.offer({ messageId: 3, content: '请补充测试覆盖' });
      yield resultMsg({ result: 'round-1' });
      yield assistantText('第二回合：按注入指令补齐');
      yield resultMsg({ result: 'round-2' });
    };

  const injectCtx = (): {
    bridge: TaskInjectBridge;
    acks: InjectAcks[];
    writes: string[];
    ended: number;
    seenOptions: Array<Record<string, unknown>>;
  } => {
    const acks: InjectAcks[] = [];
    const bridge = new TaskInjectBridge((item, state) => acks.push({ item, state }));
    return { bridge, acks, writes: [], ended: 0, seenOptions: [] };
  };

  it('注入写入 → ack injected；result 回合边界有写入 → 跳过终态续消费（第二回合生效）；终局 endInput + complete', async () => {
    const ctx = injectCtx();
    const deps = makeDeps({ query: injectableQuery(ctx) as unknown as RunnerDeps['query'] });
    await runTask(conn(deps), { ...assign, injector: ctx.bridge }, deps);
    // steer 已进执行器选项（onReady 对接桥写入）
    expect((ctx.seenOptions[0] as { steer?: unknown }).steer).toBeDefined();
    // 注入即写即回执（写入内容包【用户注入】语境块——与桥单测同源）
    expect(ctx.writes).toHaveLength(1);
    expect(ctx.writes[0]).toContain('【用户注入 · 来自伴随会话');
    expect(ctx.writes[0]).toContain('请补充测试覆盖');
    expect(ctx.acks).toEqual([{ item: { messageId: 3, content: '请补充测试覆盖' }, state: 'injected' }]);
    // 终局收尾：执行器输入流关闭一次（endInput）+ complete 帧（第二回合文本入 result）
    expect(ctx.ended).toBe(1);
    const complete = deps.sent.find((f) => f.type === 'complete') as { result: string } | undefined;
    expect(complete).toBeTruthy();
    expect(complete?.result).toContain('第二回合');
  });

  it('无写入的 result → 直接终局（takePendingWrites=0）：单回合 complete + endInput 一次', async () => {
    const ctx = injectCtx();
    const plainQuery = async function* query(options: Record<string, unknown>): AsyncGenerator<unknown> {
      ctx.seenOptions.push(options);
      const steer = (options as { steer?: SteerWiring }).steer;
      steer?.onReady(
        () => true,
        () => {
          ctx.ended += 1;
        },
      );
      yield { type: 'system', subtype: 'init', session_id: 'sid-1', model: 'm' };
      yield assistantText('单回合完成');
      yield resultMsg();
    };
    const deps = makeDeps({ query: plainQuery as unknown as RunnerDeps['query'] });
    await runTask(conn(deps), { ...assign, injector: ctx.bridge }, deps);
    expect(ctx.acks).toEqual([]); // 无注入 → 无回执
    expect(ctx.ended).toBe(1);
    expect(deps.sent.filter((f) => f.type === 'complete')).toHaveLength(1);
  });

  it('无 injector → 不传 steer（聊天通道/普通任务零影响）', async () => {
    const ctx = injectCtx();
    const deps = makeDeps({ query: injectableQuery(ctx) as unknown as RunnerDeps['query'] });
    await runTask(conn(deps), assign, deps); // assign 无 injector
    expect((ctx.seenOptions[0] as { steer?: unknown }).steer).toBeUndefined();
    expect(ctx.writes).toEqual([]); // 桥未接线 → offer 无写入（假执行器里 offer 已跑但桥独立实例）
    expect(deps.sent.find((f) => f.type === 'complete')).toBeTruthy();
  });
});

describe('runTask 实时 diff 循环（T-79 乙 task_live_diff）', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** 假执行器：run 存活 aliveMs 后才出 result——留给 live diff 循环 tick 窗口 */
  function longQuery(aliveMs = 120): RunnerDeps['query'] {
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sid-1' };
      await sleep(aliveMs);
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } };
      yield { type: 'result', subtype: 'success', session_id: 'sid-1', num_turns: 2 };
    }) as unknown as RunnerDeps['query'];
  }

  function liveDeps(overrides: Partial<RunnerDeps> & { snapshots?: Array<string | null> } = {}) {
    let call = 0;
    const snapshots = overrides.snapshots ?? ['diff v1', 'diff v1', 'diff v2', 'diff v3'];
    return makeDeps({
      query: longQuery(),
      captureBaseline: vi.fn(async () => 'baselinetree'),
      captureLiveDiff: vi.fn(async () => snapshots[Math.min(call++, snapshots.length - 1)] ?? null),
      liveDiffIntervalMs: 10,
      ...overrides,
    }) as RunnerDeps & { sent: SentFrame[]; captureLiveDiff: ReturnType<typeof vi.fn> };
  }

  const sentLiveDiffs = (deps: { sent: SentFrame[] }) =>
    deps.sent.filter((f) => f.type === 'task_live_diff') as Array<{ type: string; task_id: string; diff: string; truncated: boolean }>;

  it('基线就绪后周期快照：内容变化才发帧；无变化不重发', async () => {
    const deps = liveDeps();
    await runTask(conn(deps), assign, deps);
    // run 已结束（complete），循环停；期间 10ms 间隔应已发出 v1/v2/v3 三帧（v1 重复跳过）
    const frames = sentLiveDiffs(deps);
    expect(frames.map((f) => f.diff)).toEqual(['diff v1', 'diff v2', 'diff v3']);
    expect(frames.every((f) => f.task_id === 'T-1' && f.truncated === false)).toBe(true);
  });

  it('单帧封顶：超 LIVE_DIFF_MAX_BYTES 截断 + truncated 标注（UTF-8 字节安全）', async () => {
    const big = 'x'.repeat(70 * 1024); // 70KB > 64KB 封顶
    const deps = liveDeps({ snapshots: [big] });
    await runTask(conn(deps), assign, deps);
    const frames = sentLiveDiffs(deps);
    expect(frames).toHaveLength(1);
    expect(frames[0].truncated).toBe(true);
    expect(frames[0].diff.length).toBe(64 * 1024);
    expect(deps.captureLiveDiff).toHaveBeenCalledWith(assign.workdir, 'baselinetree');
  });

  it('无基线（captureBaseline 缺失 → null）→ captureLiveDiff 不被调用（零 live diff 行为）', async () => {
    const deps = liveDeps({ captureBaseline: undefined });
    await runTask(conn(deps), assign, deps);
    expect(deps.captureLiveDiff).not.toHaveBeenCalled();
    expect(sentLiveDiffs(deps)).toHaveLength(0);
  });

  it('captureLiveDiff 缺省 → 不发帧不排程；快照抛错静默跳过不致 run 失败', async () => {
    const depsNoFn = makeDeps({ query: longQuery(), captureBaseline: vi.fn(async () => 'tree'), liveDiffIntervalMs: 10 });
    await runTask(conn(depsNoFn), assign, depsNoFn);
    expect(depsNoFn.sent.some((f) => f.type === 'task_live_diff')).toBe(false);
    expect(depsNoFn.sent.find((f) => f.type === 'complete')).toBeTruthy();

    const depsThrow = liveDeps({ captureLiveDiff: vi.fn(async () => { throw new Error('git boom'); }) });
    await runTask(conn(depsThrow), assign, depsThrow);
    expect(depsThrow.sent.find((f) => f.type === 'complete')).toBeTruthy();
    expect(sentLiveDiffs(depsThrow)).toHaveLength(0);
  });

  it('run 结束后循环停止：complete 后不再发新帧', async () => {
    let call = 0;
    const deps = liveDeps({
      // 快照持续变化，但 complete 后（captureChanges 同步点）不再有新帧
      captureLiveDiff: vi.fn(async () => `diff ${call++}`),
    });
    await runTask(conn(deps), assign, deps);
    const completeIdx = deps.sent.findIndex((f) => f.type === 'complete');
    const afterComplete = sentLiveDiffs(deps).filter((f) => deps.sent.indexOf(f) > completeIdx);
    await sleep(60); // 若循环未停，60ms 内会有新 tick 发帧
    expect(sentLiveDiffs(deps).filter((f) => deps.sent.indexOf(f) > completeIdx)).toEqual(afterComplete);
  });

  it('truncateUtf8：字节预算内完整保留，多字节字符不切半', () => {
    const ascii = 'a'.repeat(100);
    expect(truncateUtf8(ascii, 50)).toHaveLength(50);
    const cjk = '中'.repeat(100); // 每字 3 字节
    const cut = truncateUtf8(cjk, 100); // 33 字 + 1 字节余量 → 回退到 33 字
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(100);
    expect(cut).toBe('中'.repeat(33));
    expect(truncateUtf8('abc', 0)).toBe('');
    expect(truncateUtf8('短', 10)).toBe('短');
  });
});

describe('双轨超时（T-102：活性熔断 + 墙钟兜底）', () => {
  it('持续静默超 idleTimeoutS → fail{idle_timeout}（墙钟未到即熔断，detail 带静默诊断）', async () => {
    const deps = makeDeps({
      query: (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sid-1' };
        await new Promise(() => {}); // 永挂（卡死形态：无任何 SDK 消息）
      }) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), { ...assign, timeout_s: 60 }, { ...deps, idleTimeoutS: 0.05 });
    const fail = deps.sent.find((f) => f.type === 'fail');
    expect(fail).toMatchObject({ task_id: 'T-1', reason: 'idle_timeout' });
    expect(String(fail?.detail)).toContain('活性熔断');
    expect(String(fail?.detail)).toContain('idle_timeout=0s');
    expect(String(fail?.detail)).toContain('接续任务');
    expect(deps.sent.find((f) => f.type === 'timeout')).toBeUndefined();
    expect(deps.sent.find((f) => f.type === 'complete')).toBeUndefined();
  });

  it('持续出消息（stream_event 心跳）→ 不被活性熔断，正常 complete（误杀消除）', async () => {
    const deps = makeDeps({
      // 每 20ms 出一条 stream_event（长静默 bash 的存活证据），400ms 后正常收尾——
      // idle 阈值 60ms：若静默计时未刷新，100ms 内就会误熔断
      query: (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sid-1' };
        for (let i = 0; i < 20; i += 1) {
          await new Promise((r) => setTimeout(r, 20));
          yield { type: 'stream_event', event: { delta: { text: 'x' } } };
        }
        yield assistantText('done');
        yield resultMsg();
      }) as unknown as RunnerDeps['query'],
    });
    await runTask(conn(deps), { ...assign, timeout_s: 60 }, { ...deps, idleTimeoutS: 0.06 });
    expect(deps.sent.find((f) => f.type === 'complete')).toMatchObject({ task_id: 'T-1' });
    expect(deps.sent.find((f) => f.type === 'fail')).toBeUndefined();
  });

  it('timeout_s 缺省 → 平台墙钟兜底（WALL_CLOCK_FALLBACK_S=6h）仍绝对生效', async () => {
    vi.useFakeTimers();
    try {
      const deps = makeDeps({
        query: (async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'sid-1' };
          await new Promise(() => {}); // 永挂且「活跃」（活性阈值放大到永不触发，隔离墙钟轨道）
        }) as unknown as RunnerDeps['query'],
      });
      const p = runTask(conn(deps), { task_id: 'T-1', prompt: 'x', workdir: '/w' }, { ...deps, idleTimeoutS: 100_000 });
      await vi.advanceTimersByTimeAsync(6 * 3600 * 1000 + 60_000);
      await p;
      const fail = deps.sent.find((f) => f.type === 'fail');
      expect(fail).toMatchObject({ reason: 'timeout' });
      expect(String(fail?.detail)).toContain('timeout=21600s');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('postRunIntegration（T-114 worktree 模式执行后集成钩子）', () => {
  const emptyChanges = vi.fn(async () => ({ diff: 'diff --git a/x', commits: [] as Array<{ sha: string; message: string }> }));

  it('集成成功 → complete 携带落地 sha 提交；不走 legacy commitAndPush', async () => {
    const commitAndPush = vi.fn(async () => ({ ok: true, sha: 'legacy' }));
    const postRunIntegration = vi.fn(async () => ({ ok: true, sha: 'deadbeef' }));
    const deps = makeDeps({ captureChanges: emptyChanges, commitAndPush, postRunIntegration });
    await runTask(conn(deps), assign, deps);
    const complete = deps.sent.find((f) => f.type === 'complete') as { commits: Array<{ sha: string; message: string }> } | undefined;
    expect(complete).toBeTruthy();
    expect(complete!.commits).toEqual([{ sha: 'deadbeef', message: 'taskrelay: T-1' }]);
    expect(commitAndPush).not.toHaveBeenCalled();
    expect(deps.sent.find((f) => f.type === 'fail')).toBeUndefined();
  });

  it('集成上下文携带 sessionId/结果摘要摘录/取消信号（合并队列消费）', async () => {
    let seen: { sessionId: string | null; resultExcerpt: string; signal?: AbortSignal } | null = null;
    const deps = makeDeps({
      captureChanges: emptyChanges,
      postRunIntegration: async (ctx) => {
        seen = ctx;
        return { ok: true };
      },
    });
    await runTask(conn(deps), assign, deps);
    expect(seen).not.toBeNull();
    expect(seen!.sessionId).toBe('sid-1');
    expect(seen!.resultExcerpt).toContain('doing work');
    expect(seen!.signal).toBeInstanceOf(AbortSignal);
    // 无 sha → complete 不带 commits（无任务变更场景）
    const complete = deps.sent.find((f) => f.type === 'complete') as { commits?: unknown } | undefined;
    expect(complete!.commits).toBeUndefined();
  });

  it('集成失败 → fail{internal_error} 携带人工兜底 detail；不发 complete', async () => {
    const deps = makeDeps({
      captureChanges: emptyChanges,
      postRunIntegration: async () => ({ ok: false, reason: 'merge_exhausted', detail: '【合并未收敛 → 人工兜底】冲突文件：a.txt' }),
    });
    await runTask(conn(deps), assign, deps);
    const fail = deps.sent.find((f) => f.type === 'fail') as { reason: string; detail?: string } | undefined;
    expect(fail).toBeTruthy();
    expect(fail!.reason).toBe('internal_error');
    expect(fail!.detail).toContain('人工兜底');
    expect(deps.sent.find((f) => f.type === 'complete')).toBeUndefined();
  });

  it('集成期间墙钟/活性熔断让位：集成跨越 timeout_s 上限仍正常落 complete（队列自带超时语义）', async () => {
    const deps = makeDeps({
      captureChanges: emptyChanges,
      postRunIntegration: async () => {
        await new Promise((r) => setTimeout(r, 1300)); // 集成跨越墙钟上限（timeout_s=1）
        return { ok: true, sha: 'landed' };
      },
    });
    await runTask(conn(deps), { ...assign, timeout_s: 1 }, deps);
    const complete = deps.sent.find((f) => f.type === 'complete') as { commits: Array<{ sha: string }> } | undefined;
    expect(complete, 'timer 已让位集成——不误报 timeout').toBeTruthy();
    expect(complete!.commits).toEqual([{ sha: 'landed', message: 'taskrelay: T-1' }]);
    expect(deps.sent.find((f) => f.type === 'fail')).toBeUndefined();
  }, 10000);
});
