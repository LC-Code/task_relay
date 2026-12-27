import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runChat,
  handleChatAssign,
  CHAT_DISALLOWED_TOOLS,
  type ChatAssignFrame,
  type ChatRunnerDeps,
  type ChatAssignHandlerDeps,
} from '../src/chat-runner.js';
import { WorkdirLock } from '../src/queue.js';
import type { SentFrame } from '../src/runner.js';

/**
 * 聊天回合执行器测试（chat-runner）：query 替身注入，断言 chat_reply/chat_fail 帧与
 * query options（resume/权限/选项合并）。纯对话通道：无标记行解析/产物/成果裁定副作用。
 * 独立聊天线程（T-54 方案 A）：不取 workdir 锁（与任务并发）+ 只读硬约束 disallowedTools。
 */

const baseFrame: ChatAssignFrame = {
  chat_id: 7,
  message_id: 42,
  prompt: '我想加导出功能',
  workdir: '/home/u/proj',
};

function collector(): { frames: SentFrame[]; conn: { send: (f: SentFrame) => void } } {
  const frames: SentFrame[] = [];
  return { frames, conn: { send: (f) => frames.push(f) } };
}

async function* gen(msgs: unknown[]): AsyncGenerator<unknown> {
  for (const m of msgs) yield m;
}

const initMsg = { type: 'system', subtype: 'init', session_id: 'cli-sess-1' };
const textMsg = (t: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
const resultMsg = (over: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', ...over });

describe('runChat 成功路径', () => {
  it('init+assistant+result → chat_reply（多段文本拼接、session/cost/turns 回传）', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      query: () => gen([initMsg, textMsg('第一段'), textMsg('第二段'), resultMsg({ total_cost_usd: 0.02, num_turns: 1 })]),
    };
    await runChat(conn, baseFrame, deps);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      type: 'chat_reply',
      chat_id: 7,
      message_id: 42,
      session_id: 'cli-sess-1',
      result: '第一段第二段',
      cost_usd: 0.02,
      num_turns: 1,
    });
  });

  it('resume 接续：帧 session_id 传入 query options.resume；无 init 消息时 reply 沿用该 session', async () => {
    const { frames, conn } = collector();
    let seen: Record<string, unknown> = {};
    const deps: ChatRunnerDeps = {
      query: (options) => {
        seen = options;
        // 无 system/init：reply 沿用帧 resume 的 session_id（init 缺失路径）
        return gen([textMsg('答'), resultMsg()]);
      },
    };
    await runChat(conn, { ...baseFrame, session_id: 'cli-old' }, deps);
    expect(seen.resume).toBe('cli-old');
    expect(frames[0]).toMatchObject({ type: 'chat_reply', session_id: 'cli-old', result: '答' });
    expect(frames[0].cost_usd).toBeUndefined();
    expect(frames[0].num_turns).toBeUndefined();
  });

  it('query options：prompt/cwd/权限模式/sdkOptions 合并/无 partial/abortController', async () => {
    const { conn } = collector();
    let seen: Record<string, unknown> = {};
    const deps: ChatRunnerDeps = {
      query: (options) => {
        seen = options;
        return gen([initMsg, textMsg('答'), resultMsg()]);
      },
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      sdkOptions: { skills: ['s1'], mcpServers: { m: { type: 'http' } } },
    };
    await runChat(conn, baseFrame, deps);
    expect(seen.prompt).toBe('我想加导出功能');
    expect(seen.cwd).toBe('/home/u/proj');
    expect(seen.permissionMode).toBe('bypassPermissions');
    expect(seen.allowDangerouslySkipPermissions).toBe(true);
    expect(seen.includePartialMessages).toBe(false);
    expect(seen.skills).toEqual(['s1']);
    expect(seen.mcpServers).toEqual({ m: { type: 'http' } });
    expect(seen.abortController).toBeInstanceOf(AbortController);
  });

  it('缺省权限：permissionMode dontAsk、不绕权限', async () => {
    const { conn } = collector();
    let seen: Record<string, unknown> = {};
    await runChat(conn, baseFrame, {
      query: (options) => {
        seen = options;
        return gen([initMsg, textMsg('答'), resultMsg()]);
      },
    });
    expect(seen.permissionMode).toBe('dontAsk');
    expect(seen.allowDangerouslySkipPermissions).toBe(false);
  });

  it('首帧即 result（无 assistant 文本前）也正常回传；文本首尾空白裁剪', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('  答  '), resultMsg()]) });
    expect(frames[0]).toMatchObject({ result: '答' });
  });
});

describe('runChat 对话 token 上报（T-125：result.modelUsage 随 chat_reply 上行）', () => {
  it('成功路径携 modelUsage → chat_reply 帧携 model_usage（与任务侧 runner.ts 同源）', async () => {
    const { frames, conn } = collector();
    const usage = { 'claude-x': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 10, cacheCreationInputTokens: 5 } };
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('答'), resultMsg({ modelUsage: usage })]) });
    expect(frames[0]).toMatchObject({ type: 'chat_reply', model_usage: usage });
  });

  it('result 无 modelUsage（旧形态）→ 帧不携该字段（undefined，Hub 落 NULL 兼容）', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('答'), resultMsg({ total_cost_usd: 0.01 })]) });
    expect(frames[0].model_usage).toBeUndefined();
    expect(frames[0].cost_usd).toBe(0.01);
  });

  it('modelUsage 异常形状（数组/字符串）→ 防御性不携（防 Hub strict schema 整帧拒收）', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('答'), resultMsg({ modelUsage: ['bad'] })]) });
    expect(frames[0].model_usage).toBeUndefined();
    expect(frames[0].type).toBe('chat_reply'); // 帧其余字段不受染
    const { frames: frames2, conn: conn2 } = collector();
    await runChat(conn2, baseFrame, { query: () => gen([initMsg, textMsg('答'), resultMsg({ modelUsage: 'bad' })]) });
    expect(frames2[0].model_usage).toBeUndefined();
  });

  it('失败路径（result 错误子类型）→ chat_fail 不携 model_usage（失败回合金钱/ token 语义不上报）', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, {
      query: () => gen([{ type: 'result', subtype: 'error_max_turns', modelUsage: { 'claude-x': { inputTokens: 5 } } }]),
    });
    expect(frames[0]).toEqual({ type: 'chat_fail', chat_id: 7, message_id: 42, reason: 'executor_error', detail: 'result_error_max_turns' });
  });
});

describe('runChat 待确认提问（T-116：回合末 TASK_RELAY_ASK/OPTION 解析上行）', () => {
  it('ask+options 标记 → chat_reply 携 question/options（result 保持完整文本，清洁在 Hub 侧）', async () => {
    const { frames, conn } = collector();
    const text = '好的，先确认一个关键偏好——\nTASK_RELAY_ASK: 深色主题用哪种蓝色基调？\nTASK_RELAY_OPTION: 深蓝\nTASK_RELAY_OPTION: 藏蓝';
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg(text), resultMsg()]) });
    expect(frames[0]).toMatchObject({
      type: 'chat_reply',
      question: '深色主题用哪种蓝色基调？',
      options: ['深蓝', '藏蓝'],
    });
    expect(frames[0].result).toBe(text); // 标记行原样上行（hub stripAskMarkerLines 清洁叙述行）
  });

  it('ask 无选项（或仅 1 项 < OPTIONS_MIN）→ 携 question 不携 options（「等待输入答复」形态）', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('问？\nTASK_RELAY_ASK: 用 CSV 还是 Excel？'), resultMsg()]) });
    expect(frames[0].question).toBe('用 CSV 还是 Excel？');
    expect(frames[0].options).toBeUndefined();
  });

  it('无标记行普通回合 → chat_reply 不携 question/options（格局不变）', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('普通回复'), resultMsg()]) });
    expect(frames[0].question).toBeUndefined();
    expect(frames[0].options).toBeUndefined();
  });

  it('围栏内标记行不解析（假阳防护，与任务通道同语义）', async () => {
    const { frames, conn } = collector();
    const text = '示例：\n```\nTASK_RELAY_ASK: 围栏内假阳\n```\n正文';
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg(text), resultMsg()]) });
    expect(frames[0].question).toBeUndefined();
    expect(frames[0].result).toBe(text);
  });
});

describe('runChat 失败路径', () => {
  it('空回复 → chat_fail executor_error/empty_result', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, resultMsg()]) });
    expect(frames).toEqual([
      { type: 'chat_fail', chat_id: 7, message_id: 42, reason: 'executor_error', detail: 'empty_result' },
    ]);
  });

  it('成功但无会话 id（流中无 system/init 且帧无 resume）→ chat_fail executor_error/missing_session_id', async () => {
    const { frames, conn } = collector();
    // chat_reply.session_id 为 Hub schema 必填非空（min(1)）：空值整帧被丢致回合卡死 → 显式失败
    await runChat(conn, baseFrame, { query: () => gen([textMsg('答'), resultMsg()]) });
    expect(frames[0]).toMatchObject({ type: 'chat_fail', reason: 'executor_error', detail: 'missing_session_id' });
  });

  it('result 错误子类型 → chat_fail executor_error/result_<subtype>', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([{ type: 'result', subtype: 'error_max_turns' }]) });
    expect(frames[0]).toMatchObject({ type: 'chat_fail', reason: 'executor_error', detail: 'result_error_max_turns' });
  });

  it('流结束无 result → chat_fail executor_error/stream_ended_without_result', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('半截')]) });
    expect(frames[0]).toMatchObject({ type: 'chat_fail', reason: 'executor_error', detail: 'stream_ended_without_result' });
  });

  it('query 抛错 → chat_fail executor_error（错误消息入 detail）', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      query: () => {
        throw new Error('cli boom');
      },
    };
    await runChat(conn, baseFrame, deps);
    expect(frames[0]).toMatchObject({ type: 'chat_fail', reason: 'executor_error', detail: 'cli boom' });
  });

  it('生成器中途抛错（非超时）→ chat_fail executor_error', async () => {
    const { frames, conn } = collector();
    async function* mid(): AsyncGenerator<unknown> {
      yield initMsg;
      throw new Error('mid-stream');
    }
    await runChat(conn, baseFrame, { query: () => mid() });
    expect(frames[0]).toMatchObject({ type: 'chat_fail', reason: 'executor_error', detail: 'mid-stream' });
  });

  it('超时：timeout_s 到期 abort → chat_fail timeout（生成器响应 abort 结束）', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      query: async function* (options) {
        const controller = options.abortController as AbortController;
        await new Promise<void>((resolve) => {
          if (controller.signal.aborted) resolve();
          else controller.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
    await runChat(conn, { ...baseFrame, timeout_s: 0.05 }, deps);
    // T-73 复盘：聊天超时同样带人话 detail（重发重试指引）
    expect(frames).toMatchObject([{ type: 'chat_fail', chat_id: 7, message_id: 42, reason: 'timeout', detail: expect.stringContaining('重发消息重试') }]);
  });

  it('超时且生成器抛错 → 仍判 timeout（不因 throw 改判 executor_error）', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      query: async function* (options) {
        const controller = options.abortController as AbortController;
        await new Promise<void>((resolve, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => {
              // 微任务后置 timedOut 竞态：abort 监听先触发 reject，timeout 标记已置
              setTimeout(() => reject(new Error('killed')), 0);
            },
            { once: true },
          );
        });
      },
    };
    await runChat(conn, { ...baseFrame, timeout_s: 0.05 }, deps);
    expect(frames[0]).toMatchObject({ type: 'chat_fail', reason: 'timeout' });
  });

  it('settled 后重复 result 帧忽略（只回一帧）', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('答'), resultMsg(), resultMsg()]) });
    expect(frames).toHaveLength(1);
    expect(frames[0].type).toBe('chat_reply');
  });

  it('无 timeout_s → 不设定时器（正常完成路径不受影响）', async () => {
    const { frames, conn } = collector();
    await runChat(conn, baseFrame, { query: () => gen([initMsg, textMsg('答'), resultMsg()]) });
    expect(frames[0].type).toBe('chat_reply');
  });
});
/** handleChatAssign 测试替身：门禁/注册回调可观察，query 工厂记录 options */
function handlerHarness(over: Partial<ChatAssignHandlerDeps> = {}): {
  frames: SentFrame[];
  seen: Record<string, unknown>[];
  keys: string[];
  started: string[];
  ended: string[];
  deps: ChatAssignHandlerDeps;
} {
  const { frames, conn } = collector();
  const seen: Record<string, unknown>[] = [];
  const keys: string[] = [];
  const started: string[] = [];
  const ended: string[] = [];
  const deps: ChatAssignHandlerDeps = {
    isDraining: () => false,
    assertWorkdirAllowed: () => {},
    makeQuery: (key) => (options) => {
      keys.push(key);
      seen.push(options);
      return gen([initMsg, textMsg('答'), resultMsg()]);
    },
    onRunStart: (key) => started.push(key),
    onRunEnd: (key) => ended.push(key),
    defaultTimeoutS: 900,
    ...over,
  };
  return { frames, conn, seen, keys, started, ended, deps };
}

/** handleChatAssign 为 fire-and-forget：等微任务/宏任务排空断言帧 */
const drain = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('聊天只读硬约束（CHAT_DISALLOWED_TOOLS）', () => {
  it('deny 清单覆盖写类/委派类工具，保留读类工具', () => {
    for (const t of ['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit', 'Agent', 'Workflow']) {
      expect(CHAT_DISALLOWED_TOOLS).toContain(t);
    }
    for (const t of ['Read', 'Grep', 'Glob']) {
      expect(CHAT_DISALLOWED_TOOLS).not.toContain(t);
    }
  });

  it('runChat 透传 disallowedTools 到 query options（副本，防外部变更）', async () => {
    const { frames, conn } = collector();
    let seen: Record<string, unknown> = {};
    const src = ['Bash', 'Edit'];
    const deps: ChatRunnerDeps = {
      query: (options) => {
        seen = options;
        return gen([initMsg, textMsg('答'), resultMsg()]);
      },
      disallowedTools: src,
    };
    await runChat(conn, baseFrame, deps);
    expect(frames[0].type).toBe('chat_reply');
    expect(seen.disallowedTools).toEqual(src);
    expect(seen.disallowedTools).not.toBe(src);
  });

  it('无 disallowedTools → options 不带该键（任务通道零影响）', async () => {
    const { conn } = collector();
    let seen: Record<string, unknown> = {};
    await runChat(conn, baseFrame, {
      query: (options) => {
        seen = options;
        return gen([initMsg, textMsg('答'), resultMsg()]);
      },
    });
    expect('disallowedTools' in seen).toBe(false);
  });
});

describe('handleChatAssign（独立聊天线程派发）', () => {
  it('任务持同 workdir 文件锁 → 聊天回合仍执行并回 chat_reply（不互斥）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-chat-lock-'));
    const workdir = join(dir, 'repo');
    // 模拟任务执行：外部持有同 workdir 锁（聊天路径不得因它拒绝）
    const lock = new WorkdirLock(workdir, join(dir, 'locks'));
    expect(lock.tryAcquire()).toBe(true);

    const h = handlerHarness();
    handleChatAssign(h.conn, { ...baseFrame, workdir }, h.deps);
    await drain();

    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]).toMatchObject({ type: 'chat_reply', chat_id: 7, message_id: 42, result: '答' });
    expect(h.keys).toEqual(['chat-7']);
    expect(h.started).toEqual(['chat-7']);
    expect(h.ended).toEqual(['chat-7']);
    expect(h.seen[0].cwd).toBe(workdir);
    expect(h.seen[0].disallowedTools).toEqual([...CHAT_DISALLOWED_TOOLS]);
    lock.release();
  });

  it('bypass 权限模式下仍注入只读 deny（deny 优先于权限模式）', async () => {
    const h = handlerHarness({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      sdkOptions: { extraArgs: ['--foo'] },
    });
    handleChatAssign(h.conn, baseFrame, h.deps);
    await drain();
    expect(h.seen[0].permissionMode).toBe('bypassPermissions');
    expect(h.seen[0].allowDangerouslySkipPermissions).toBe(true);
    expect(h.seen[0].disallowedTools).toEqual([...CHAT_DISALLOWED_TOOLS]);
    expect(h.seen[0].extraArgs).toEqual(['--foo']);
  });

  it('drain 门禁 → chat_fail{busy}，不起跑、不登记在跑', async () => {
    const h = handlerHarness({ isDraining: () => true });
    handleChatAssign(h.conn, baseFrame, h.deps);
    await drain();
    expect(h.frames).toEqual([{ type: 'chat_fail', chat_id: 7, message_id: 42, reason: 'busy' }]);
    expect(h.keys).toEqual([]);
    expect(h.started).toEqual([]);
  });

  it('workdir 未授权 → chat_fail{workdir_not_allowed}，不起跑', async () => {
    const h = handlerHarness({
      assertWorkdirAllowed: () => {
        throw new Error('not allowed');
      },
    });
    handleChatAssign(h.conn, baseFrame, h.deps);
    await drain();
    expect(h.frames).toEqual([{ type: 'chat_fail', chat_id: 7, message_id: 42, reason: 'workdir_not_allowed' }]);
    expect(h.started).toEqual([]);
  });

  it('timeout_s 缺省取 defaultTimeoutS（runChat 定时器据此触发 timeout）', async () => {
    const hang = (options: Record<string, unknown>): AsyncGenerator<unknown> =>
      (async function* () {
        const controller = options.abortController as AbortController;
        await new Promise<void>((_resolve, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => setTimeout(() => reject(new Error('killed')), 0),
            { once: true },
          );
        });
      })();
    const h = handlerHarness({ defaultTimeoutS: 0.05, makeQuery: () => hang });
    handleChatAssign(h.conn, baseFrame, h.deps);
    await new Promise((r) => setTimeout(r, 120));
    expect(h.frames[0]).toMatchObject({ type: 'chat_fail', reason: 'timeout' });
  });

  it('帧显式 timeout_s 优先于 defaultTimeoutS', async () => {
    const hang = (options: Record<string, unknown>): AsyncGenerator<unknown> =>
      (async function* () {
        const controller = options.abortController as AbortController;
        await new Promise<void>((_resolve, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => setTimeout(() => reject(new Error('killed')), 0),
            { once: true },
          );
        });
      })();
    // defaultTimeoutS 巨大：若帧值未被采用，测试会挂到 vitest 超时而非快速 timeout
    const h = handlerHarness({ defaultTimeoutS: 3600, makeQuery: () => hang });
    handleChatAssign(h.conn, { ...baseFrame, timeout_s: 0.05 }, h.deps);
    await new Promise((r) => setTimeout(r, 120));
    expect(h.frames[0]).toMatchObject({ type: 'chat_fail', reason: 'timeout' });
  });

  it('runChat 失败路径也走 onRunEnd（在跑登记不泄漏）', async () => {
    const h = handlerHarness({
      makeQuery: () => async function* (): AsyncGenerator<unknown> {
        throw new Error('spawn boom');
      },
    });
    handleChatAssign(h.conn, baseFrame, h.deps);
    await drain();
    expect(h.frames[0]).toMatchObject({ type: 'chat_fail', reason: 'executor_error', detail: 'spawn boom' });
    expect(h.ended).toEqual(['chat-7']);
  });
});

describe('chat_assign 图片附件（下载 → prompt 烘入本地路径 → 回合末清理）', () => {
  const imgFrame: ChatAssignFrame = {
    ...baseFrame,
    images: [{ id: 3, filename: 'ref.png', mime_type: 'image/png', size: 10 }],
  };

  it('带图成功：downloadImages 收 chatId/messageId/images；prompt prepend【参考图片】路径块；回合结束 cleanup', async () => {
    const downloaded: Array<{ chatId: number; messageId: number; images: unknown }> = [];
    const cleaned: Array<[number, number]> = [];
    const h = handlerHarness({
      downloadImages: async (input) => {
        downloaded.push(input);
        return { ok: true, paths: ['/conf/chat-inputs/7-42/ref.png'] };
      },
      cleanupImages: (chatId, messageId) => {
        cleaned.push([chatId, messageId]);
      },
    });
    await handleChatAssign(h.conn, imgFrame, h.deps);
    await drain();

    expect(downloaded).toHaveLength(1);
    expect(downloaded[0]).toMatchObject({ chatId: 7, messageId: 42 });
    expect(downloaded[0]!.images).toEqual(imgFrame.images);
    const prompt = String(h.seen[0].prompt);
    expect(prompt).toContain('【参考图片】已下载到本地路径，用 Read 工具查看');
    expect(prompt).toContain('- /conf/chat-inputs/7-42/ref.png');
    expect(prompt).toContain(baseFrame.prompt); // 原 prompt 保留在后
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]).toMatchObject({ type: 'chat_reply', chat_id: 7, message_id: 42 });
    expect(h.started).toEqual(['chat-7']);
    expect(h.ended).toEqual(['chat-7']);
    expect(cleaned).toEqual([[7, 42]]); // 回合结束清理（在 runChat finally）
  });

  it('下载失败 → chat_fail{executor_error, image_download_failed}；cleanup 清残留；不起跑不登记', async () => {
    const cleaned: Array<[number, number]> = [];
    const h = handlerHarness({
      downloadImages: async () => ({ ok: false, code: 'http_404' }),
      cleanupImages: (chatId, messageId) => {
        cleaned.push([chatId, messageId]);
      },
    });
    await handleChatAssign(h.conn, imgFrame, h.deps);
    expect(h.frames).toEqual([
      { type: 'chat_fail', chat_id: 7, message_id: 42, reason: 'executor_error', detail: 'image_download_failed: http_404' },
    ]);
    expect(h.keys).toEqual([]);
    expect(h.started).toEqual([]);
    expect(cleaned).toEqual([[7, 42]]);
  });

  it('downloadImages 未注入（旧接线兼容）→ 跳过快照直跑；帧无 images → 不触发下载', async () => {
    const h = handlerHarness(); // 无 downloadImages
    await handleChatAssign(h.conn, imgFrame, h.deps);
    await drain();
    expect(h.frames[0]).toMatchObject({ type: 'chat_reply' });
    expect(String(h.seen[0].prompt)).toBe(baseFrame.prompt);

    let called = 0;
    const h2 = handlerHarness({
      downloadImages: async () => {
        called += 1;
        return { ok: true, paths: [] };
      },
    });
    await handleChatAssign(h2.conn, baseFrame, h2.deps); // 无图帧
    await drain();
    expect(called).toBe(0);
    expect(String(h2.seen[0].prompt)).toBe(baseFrame.prompt);
  });

  it('runChat 失败路径同样 cleanup（临时目录不泄漏）', async () => {
    const cleaned: Array<[number, number]> = [];
    const h = handlerHarness({
      downloadImages: async () => ({ ok: true, paths: ['/conf/chat-inputs/7-42/ref.png'] }),
      cleanupImages: (chatId, messageId) => {
        cleaned.push([chatId, messageId]);
      },
      makeQuery: () => async function* (): AsyncGenerator<unknown> {
        throw new Error('spawn boom');
      },
    });
    await handleChatAssign(h.conn, imgFrame, h.deps);
    await drain();
    expect(h.frames[0]).toMatchObject({ type: 'chat_fail', reason: 'executor_error', detail: 'spawn boom' });
    expect(cleaned).toEqual([[7, 42]]);
  });
});

describe('双轨超时与工具活动帧（T-102）', () => {
  const toolUseMsg = (name: string, target: string) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name, input: { cmd: target }, id: 'tu-1' }] },
  });

  it('持续静默超 idleTimeoutS → chat_fail{timeout}，detail 标明活性熔断', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      // 真 SDK 语义：abort → 流抛错终止（假流须镜像，否则 abort 无法打断永挂生成器）
      query: (options) =>
        async function* (): AsyncGenerator<unknown> {
          yield initMsg;
          await new Promise((_, rej) => {
            options.abortController?.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
          });
        }(),
      idleTimeoutS: 0.05,
    };
    await runChat(conn, { ...baseFrame, timeout_s: 60 }, deps);
    const fail = frames.find((f) => f.type === 'chat_fail');
    expect(fail).toMatchObject({ chat_id: 7, message_id: 42, reason: 'timeout' });
    expect(String(fail?.detail)).toContain('活性熔断');
    expect(String(fail?.detail)).toContain('可重发消息重试');
  });

  it('回合内 tool_use → chat_tool_activity 帧（工具名+target 摘要）；节流窗口内只留最新（补发）', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      query: async function* (): AsyncGenerator<unknown> {
        yield initMsg;
        yield toolUseMsg('Read', 'cat a.ts'); // t=0 立即发
        await new Promise((r) => setTimeout(r, 10));
        yield toolUseMsg('Grep', 'grep TODO'); // t≈10 落窗口 → pending
        await new Promise((r) => setTimeout(r, 10));
        yield toolUseMsg('Glob', 'glob src'); // t≈20 覆盖 pending（最新态）
        await new Promise((r) => setTimeout(r, 60)); // t≈80 > 排程点 t=50：补发 Glob 后才收尾
        yield textMsg('答');
        yield resultMsg();
      },
      activityIntervalMs: 50,
    };
    await runChat(conn, { ...baseFrame, timeout_s: 60 }, deps);
    const activity = frames.filter((f) => f.type === 'chat_tool_activity') as Array<Record<string, unknown>>;
    // 首条立即发 + 节流窗口内三次合并为「最新态」补发一条
    expect(activity).toHaveLength(2);
    expect(activity[0]).toMatchObject({ chat_id: 7, message_id: 42, tool: 'Read', summary: 'cat a.ts' });
    expect(activity[1]).toMatchObject({ tool: 'Glob' }); // 补发的是最新一次调用（非窗口内首条）
    // 活动帧之外仍有最终 reply
    expect(frames.find((f) => f.type === 'chat_reply')).toBeTruthy();
  });

  it('节流窗口过后新调用立即发帧（≥interval 间隔推进）；空工具名不发', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      query: async function* (): AsyncGenerator<unknown> {
        yield initMsg;
        yield toolUseMsg('Read', 'cat a.ts');
        await new Promise((r) => setTimeout(r, 70));
        yield toolUseMsg('Grep', 'grep TODO');
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: '', input: {}, id: 'tu-x' }] } };
        yield textMsg('答');
        yield resultMsg();
      },
      activityIntervalMs: 50,
    };
    await runChat(conn, { ...baseFrame, timeout_s: 60 }, deps);
    const activity = frames.filter((f) => f.type === 'chat_tool_activity') as Array<Record<string, unknown>>;
    expect(activity).toHaveLength(2);
    expect(activity[1]).toMatchObject({ tool: 'Grep', summary: 'grep TODO' });
  });

  it('回合结束（reply）后不再发活动帧（pending 补发帧随定态丢弃）', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      query: async function* (): AsyncGenerator<unknown> {
        yield initMsg;
        yield toolUseMsg('Read', 'cat a.ts');
        yield textMsg('答');
        yield resultMsg(); // reply 定态
      },
      activityIntervalMs: 30,
    };
    await runChat(conn, { ...baseFrame, timeout_s: 60 }, deps);
    const replyIdx = frames.findIndex((f) => f.type === 'chat_reply');
    const after = frames.slice(replyIdx + 1).filter((f) => f.type === 'chat_tool_activity');
    expect(after).toHaveLength(0);
  });
});

describe('T-137 人类中断（chat_cancel → chat_cancelled 回执）', () => {
  it('起跑前已取消（cancel 帧早于 query 登记到达）→ 立即 chat_cancelled，不启 CLI 子进程', async () => {
    const { frames, conn } = collector();
    let queryCalled = false;
    const deps: ChatRunnerDeps = {
      query: () => {
        queryCalled = true;
        return gen([initMsg, resultMsg()]);
      },
      isCancelled: () => true,
    };
    await runChat(conn, baseFrame, deps);
    expect(queryCalled).toBe(false);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: 'chat_cancelled', chat_id: 7, message_id: 42 });
    expect(frames[0]!.partial_result).toBeUndefined(); // 未产出文本不携
  });

  it('流中途 abort（生成器抛错）→ chat_cancelled 携 partial 原文与 session_id（非 chat_fail timeout）', async () => {
    const { frames, conn } = collector();
    let cancelled = false;
    const deps: ChatRunnerDeps = {
      query: async function* (): AsyncGenerator<unknown> {
        yield initMsg;
        yield textMsg('中断前的半截回复');
        cancelled = true; // chat_cancel 帧到达（cli.ts 登记 + abort）
        throw new Error('aborted');
      },
      isCancelled: () => cancelled,
    };
    await runChat(conn, baseFrame, deps);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      type: 'chat_cancelled',
      chat_id: 7,
      message_id: 42,
      session_id: 'cli-sess-1',
      partial_result: '中断前的半截回复',
    });
  });

  it('取消与 result success 竞态（流消费中 cancel 帧到达，先于回传处理）→ chat_cancelled 优先（partial=全文）', async () => {
    const { frames, conn } = collector();
    let cancelled = false;
    const deps: ChatRunnerDeps = {
      query: async function* (): AsyncGenerator<unknown> {
        yield initMsg;
        yield textMsg('完整回复');
        cancelled = true; // chat_cancel 帧在 result 处理前到达
        yield resultMsg();
      },
      isCancelled: () => cancelled,
    };
    await runChat(conn, baseFrame, deps);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: 'chat_cancelled', partial_result: '完整回复' });
  });

  it('流正常结束无 result + 已取消 → chat_cancelled（不误判 timeout/executor_error）', async () => {
    const { frames, conn } = collector();
    let cancelled = false;
    const deps: ChatRunnerDeps = {
      query: async function* (): AsyncGenerator<unknown> {
        yield initMsg;
        yield textMsg('半截');
        cancelled = true;
        // 无 result 直接结束（abort 后流终止形态之一）
      },
      isCancelled: () => cancelled,
    };
    await runChat(conn, baseFrame, deps);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: 'chat_cancelled', partial_result: '半截' });
  });

  it('未取消（isCancelled 缺省/false）→ 原路径不变（chat_reply）', async () => {
    const { frames, conn } = collector();
    const deps: ChatRunnerDeps = {
      query: () => gen([initMsg, textMsg('答'), resultMsg()]),
      isCancelled: () => false,
    };
    await runChat(conn, baseFrame, deps);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: 'chat_reply' });
  });

  it('handleChatAssign 透传 isCancelled（key 闭包缝）：登记取消 → 起跑即回执', async () => {
    const { frames, conn } = collector();
    await handleChatAssign(
      conn,
      baseFrame,
      {
        isDraining: () => false,
        assertWorkdirAllowed: () => undefined,
        makeQuery: () => () => gen([initMsg, resultMsg()]),
        onRunStart: () => undefined,
        onRunEnd: () => undefined,
        defaultTimeoutS: 300,
        isCancelled: (key) => key === 'chat-7',
      },
    );
    // handleChatAssign 为 void 异步（runChat 不 await）——等微任务队列排空
    await new Promise((r) => setTimeout(r, 0));
    expect(frames.some((f) => f.type === 'chat_cancelled')).toBe(true);
    expect(frames.some((f) => f.type === 'chat_reply')).toBe(false);
  });
});
