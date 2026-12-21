import { describe, expect, it } from 'vitest';
import { runChat, type ChatAssignFrame, type ChatRunnerDeps } from '../src/chat-runner.js';
import type { SentFrame } from '../src/runner.js';

/**
 * 聊天回合执行器测试（chat-runner）：query 替身注入，断言 chat_reply/chat_fail 帧与
 * query options（resume/权限/选项合并）。纯对话通道：无标记行解析/产物/成果裁定副作用。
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
    expect(frames).toEqual([{ type: 'chat_fail', chat_id: 7, message_id: 42, reason: 'timeout' }]);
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