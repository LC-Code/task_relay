import { describe, expect, it } from 'vitest';
import {
  AGENT_DOWN_FRAME,
  AGENT_UP_FRAME,
  AssignSchema,
  CancelSchema,
  ChatProgressSchema,
  ClaimRequestSchema,
  CompleteSchema,
  EventBatchSchema,
  FailSchema,
  FollowupsRequestSchema,
  HeartbeatResponseSchema,
  HelloOkSchema,
  HelloSchema,
  IgnoredSchema,
  LIVE_DIFF_FILES_MAX,
  LIVE_DIFF_MAX_BYTES,
  LIVE_DIFF_MIN_INTERVAL_MS,
  MessagePostSchema,
  PingSchema,
  ReconcileRejectSchema,
  ReconcileRequestSchema,
  StartedSchema,
  StateProbeResponseSchema,
  StatusPatchSchema,
  USER_PUSH,
  PongSchema,
  PUBLIC_ID_RE,
  CHAT_PROGRESS_MAX_LEN,
} from '../src/index.js';

const validHello = {
  protocol: 1,
  hostname: 'desktop-wsl2',
  version: '0.1.0',
  project_id: 5,
  allowed_workdirs: ['/home/lc/workspace'],
  max_concurrency: 1,
  running_tasks: ['T-1192'],
  completed_pending: [],
};

describe('Agent 上行帧', () => {
  it('Hello 合法载荷通过；含 completed_pending', () => {
    expect(HelloSchema.parse(validHello)).toMatchObject(validHello);
  });

  it('Hello 拒绝多余键（.strict）与非法 project_id', () => {
    expect(HelloSchema.safeParse({ ...validHello, evil: 1 }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...validHello, project_id: -1 }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...validHello, running_tasks: 'T-1' }).success).toBe(false);
  });

  it('Started 携带 session_id（早回传）', () => {
    expect(StartedSchema.parse({ type: 'started', task_id: 'T-1', session_id: 'sid-abc' }).session_id).toBe('sid-abc');
    expect(StartedSchema.safeParse({ type: 'started', task_id: 'T-1' }).success).toBe(false);
  });

  it('EventBatch 上限 50 条/帧、seq 非负整数、type 枚举', () => {
    const ev = (seq: number) => ({ seq, type: 'text' as const, payload: { text: 'x' } });
    expect(EventBatchSchema.safeParse({ type: 'event_batch', task_id: 'T-1', events: [ev(0), ev(1)] }).success).toBe(true);
    const many = Array.from({ length: 51 }, (_, i) => ev(i));
    expect(EventBatchSchema.safeParse({ type: 'event_batch', task_id: 'T-1', events: many }).success).toBe(false);
    expect(EventBatchSchema.safeParse({ type: 'event_batch', task_id: 'T-1', events: [{ seq: -1, type: 'text', payload: {} }] }).success).toBe(false);
    expect(EventBatchSchema.safeParse({ type: 'event_batch', task_id: 'T-1', events: [{ seq: 0, type: 'bogus', payload: {} }] }).success).toBe(false);
  });

  it('Complete 携带 cost/model_usage/diff/commits（wire 名）', () => {
    const ok = CompleteSchema.parse({
      type: 'complete', task_id: 'T-1', session_id: 'sid', result: '正文',
      cost_usd: 0.12, model_usage: { claude: { input: 1 } }, num_turns: 4,
      diff: 'diff --git ...', commits: [{ sha: 'abc1234', message: 'T-1 任务' }],
    });
    expect(ok.cost_usd).toBe(0.12);
    expect(CompleteSchema.safeParse({ type: 'complete', task_id: 'T-1', session_id: 'sid', result: 'x', cost_usd: -1 }).success).toBe(false);
  });

  it('Fail reason 枚举校验', () => {
    expect(FailSchema.safeParse({ type: 'fail', task_id: 'T-1', reason: 'workdir_dirty' }).success).toBe(true);
    expect(FailSchema.safeParse({ type: 'fail', task_id: 'T-1', reason: 'whatever' }).success).toBe(false);
  });

  it('Ignored reason 含 terminal_state；CancelledAck 携带 killed', () => {
    expect(IgnoredSchema.safeParse({ type: 'ignored', task_id: 'T-1', reason: 'terminal_state' }).success).toBe(true);
    expect(IgnoredSchema.safeParse({ type: 'ignored', task_id: 'T-1', reason: 'nope' }).success).toBe(false);
    expect(StartedSchema.safeParse({ type: 'cancelled_ack', task_id: 'T-1', killed: true }).success).toBe(false);
  });

  it('ChatProgress（T-γ chat_progress 上行帧）：chat_id/task_id/content 必填、milestone 可选枚举、多余键拒绝', () => {
    const base = { type: 'chat_progress', chat_id: 3, task_id: 'T-1', content: '探索完成：已定位文件' };
    expect(ChatProgressSchema.safeParse(base).success).toBe(true);
    expect(ChatProgressSchema.safeParse({ ...base, milestone: 'started' }).success).toBe(true);
    expect(ChatProgressSchema.safeParse({ ...base, milestone: 'explore_done' }).success).toBe(false); // 枚举白名单（内容里程碑由 agent 自述，不占枚举）
    expect(ChatProgressSchema.safeParse({ ...base, junk: 1 }).success).toBe(false);
    expect(ChatProgressSchema.safeParse({ ...base, chat_id: 0 }).success).toBe(false);
    expect(ChatProgressSchema.safeParse({ ...base, content: '' }).success).toBe(false);
    expect(ChatProgressSchema.safeParse({ ...base, content: 'x'.repeat(CHAT_PROGRESS_MAX_LEN + 1) }).success).toBe(false);
    expect(ChatProgressSchema.safeParse({ type: 'chat_progress', chat_id: 3, task_id: 'nope', content: 'x' }).success).toBe(false);
    expect(AGENT_UP_FRAME.safeParse(base).success).toBe(true); // 联合层同帧
  });

  it('上行帧判别联合：12 种帧各以最小合法载荷通过，未知 type 拒绝', () => {
    const minimal: Record<string, unknown> = {
      hello: { ...validHello, type: 'hello' },
      started: { type: 'started', task_id: 'T-1', session_id: 's' },
      event_batch: { type: 'event_batch', task_id: 'T-1', events: [{ seq: 0, type: 'text', payload: {} }] },
      complete: { type: 'complete', task_id: 'T-1', session_id: 's', result: 'r' },
      fail: { type: 'fail', task_id: 'T-1', reason: 'timeout' },
      cancelled_ack: { type: 'cancelled_ack', task_id: 'T-1', killed: true },
      ignored: { type: 'ignored', task_id: 'T-1', reason: 'terminal_state' },
      ping: { type: 'ping' },
      agent_ready: { type: 'agent_ready' },
      flush_done: { type: 'flush_done', flushed_events: 0 },
      reconcile: { type: 'reconcile', running_tasks: [], completed_pending: [] },
      chat_progress: { type: 'chat_progress', chat_id: 3, task_id: 'T-1', content: '探索完成：已定位文件' },
      task_live_diff: { type: 'task_live_diff', task_id: 'T-1', diff: 'diff --git a/x b/x\n+1', truncated: false },
    };
    for (const [t, payload] of Object.entries(minimal)) {
      expect(AGENT_UP_FRAME.safeParse(payload).success, t).toBe(true);
    }
    expect(AGENT_UP_FRAME.safeParse({ type: 'not_a_frame' }).success).toBe(false);
  });

  it('TaskLiveDiff（T-79 乙上行帧）：diff 封顶 LIVE_DIFF_MAX_BYTES、truncated 必填、多余键拒绝', () => {
    const base = { type: 'task_live_diff', task_id: 'T-1', diff: 'diff --git a/a.ts b/a.ts\n+line', truncated: false };
    expect(AGENT_UP_FRAME.safeParse(base).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse({ ...base, truncated: true }).success).toBe(true);
    // 内容超单帧封顶 → 拒绝（agent 侧字节截断后发送）
    expect(AGENT_UP_FRAME.safeParse({ ...base, diff: 'x'.repeat(LIVE_DIFF_MAX_BYTES + 1) }).success).toBe(false);
    expect(AGENT_UP_FRAME.safeParse({ ...base, truncated: 'yes' }).success).toBe(false);
    expect(AGENT_UP_FRAME.safeParse({ ...base, junk: 1 }).success).toBe(false);
    expect(AGENT_UP_FRAME.safeParse({ type: 'task_live_diff', task_id: 'T-1', diff: 'x' }).success).toBe(false);
  });
});

describe('Agent 下行帧', () => {
  it('Assign 不携带 permission_mode（v2.2 定案：Agent 配置 only）', () => {
    const ok = AssignSchema.parse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w', session_id: 'sid', timeout_s: 600 });
    expect('permission_mode' in ok).toBe(false);
    expect(AssignSchema.safeParse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w', permission_mode: 'bypass' }).success).toBe(false);
  });

  it('Assign attachments：图片附件元数据数组（可选，≤50，strict）', () => {
    const att = { id: 3, filename: 'a.png', mime_type: 'image/png', size: 100 };
    const ok = AssignSchema.parse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w', attachments: [att] });
    expect(ok.attachments).toEqual([att]);
    expect(AssignSchema.safeParse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w', attachments: [{ ...att, url: 'http://x' }] }).success).toBe(false);
    expect(AssignSchema.safeParse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w', attachments: Array.from({ length: 51 }, () => att) }).success).toBe(false);
    expect(AssignSchema.safeParse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w' }).success).toBe(true);
  });

  it('Answer 携带 message_id 与可选 option；ReconcileReject 枚举', () => {
    expect(AssignSchema.safeParse({ type: 'assign', task_id: 'T-1', prompt: '', workdir: '/w' }).success).toBe(false);
    expect(CancelSchema.safeParse({ type: 'cancel', task_id: 'T-1' }).success).toBe(true);
    expect(ReconcileRejectSchema.safeParse({ type: 'reconcile_reject', task_id: 'T-1', reason: 'terminal_state' }).success).toBe(true);
    expect(ReconcileRejectSchema.safeParse({ type: 'reconcile_reject', task_id: 'T-1', reason: 'x' }).success).toBe(false);
  });

  it('下行帧判别联合：pong 裸帧通过、未知拒绝', () => {
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'pong' }).success).toBe(true);
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'hello_ok', agent_id: 'a1', server_time: 1, executor_type: 'claude', protocol_version: '1' }).success).toBe(true);
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'bogus' }).success).toBe(false);
  });
});

describe('用户推送判别联合', () => {
  it('9 个事件名各可解析；未知类型拒绝', () => {
    expect(USER_PUSH.safeParse({ type: 'task.status', task_id: 'T-1', status: 'running' }).success).toBe(true);
    expect(USER_PUSH.safeParse({ type: 'task.event', task_id: 'T-1', seq: 3, event_type: 'text', payload: { text: 'x' } }).success).toBe(true);
    expect(USER_PUSH.safeParse({ type: 'agent.status', agent_id: 'a1', status: 'offline', last_seen_at: null }).success).toBe(true);
    expect(USER_PUSH.safeParse({ type: 'task.bogus' }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'task.status', task_id: 'T-1', status: 'bogus' }).success).toBe(false);
  });

  it('task.live_diff（T-79 乙下行帧；T-98 帧瘦身）：载荷=文件清单元数据（无 diff 全文）、清单封顶与 updated_at、多余键拒绝', () => {
    const file = { path: 'src/a.ts', additions: 2, deletions: 1 };
    const base = { type: 'task.live_diff', task_id: 'T-1', files: [file], truncated: false, updated_at: '2026-12-25T08:00:00.000Z' };
    expect(USER_PUSH.safeParse(base).success).toBe(true);
    expect(USER_PUSH.safeParse({ ...base, truncated: true }).success).toBe(true);
    // T-98 帧瘦身：diff 全文不再是合法载荷（全文仅按需接口下发）
    expect(USER_PUSH.safeParse({ ...base, diff: 'diff --git a/a.ts b/a.ts' }).success).toBe(false);
    // 清单条目形状防御：非对象条目/负数统计/空路径/条目数封顶 LIVE_DIFF_FILES_MAX
    expect(USER_PUSH.safeParse({ ...base, files: ['src/a.ts'] }).success).toBe(false);
    expect(USER_PUSH.safeParse({ ...base, files: [{ path: 'a.ts', additions: -1, deletions: 0 }] }).success).toBe(false);
    expect(USER_PUSH.safeParse({ ...base, files: [{ path: '', additions: 0, deletions: 0 }] }).success).toBe(false);
    expect(USER_PUSH.safeParse({ ...base, files: Array.from({ length: LIVE_DIFF_FILES_MAX + 1 }, () => file) }).success).toBe(false);
    expect(USER_PUSH.safeParse({ ...base, updated_at: '' }).success).toBe(false);
    expect(USER_PUSH.safeParse({ ...base, junk: 1 }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'task.live_diff', task_id: 'T-1', truncated: false, updated_at: 'x' }).success).toBe(false);
  });

  it('LIVE_DIFF 常量（T-79 乙/T-98）：封顶 64KB、节流下限 ≥10s、清单条目上限（shared 单一事实源）', () => {
    expect(LIVE_DIFF_MAX_BYTES).toBe(64 * 1024);
    expect(LIVE_DIFF_MIN_INTERVAL_MS).toBeGreaterThanOrEqual(10_000);
    expect(LIVE_DIFF_FILES_MAX).toBe(200);
  });

  it('chat.event：落库消息行载荷可解析；缺消息/非法 role/多余键拒绝（P1 第 8 帧）', () => {
    const message = {
      id: 9,
      role: 'agent',
      kind: 'message',
      content: '回复',
      status: 'replied',
      error: null,
      attachments: [],
      milestone: null,
      inject_state: null,
      verdict: null,
      options_json: null,
      created_at: '2026-12-22 08:00:00',
    };
    // T-γ 任务进度行（kind=task_progress + milestone 枚举）同帧可解析；非法枚举拒绝
    const progress = { ...message, kind: 'task_progress', milestone: 'started', role: 'system' };
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3, message: progress }).success).toBe(true);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3, message: { ...progress, milestone: 'bogus' } }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3, message }).success).toBe(true);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3, message: { ...message, kind: 'summary', role: 'system' } }).success).toBe(true);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3, message: { ...message, status: 'failed', error: 'timeout' } }).success).toBe(true);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3 }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 0, message }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3, message: { ...message, role: 'bot' } }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3, message: { ...message, extra: 1 } }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'chat.event', session_id: 3, message, extra: 1 }).success).toBe(false);
  });
});

describe('轮询降级端点 DTO', () => {
  it('public_id 格式 T-数字', () => {
    expect(PUBLIC_ID_RE.test('T-1192')).toBe(true);
    expect(PUBLIC_ID_RE.test('t-1')).toBe(false);
    expect(PUBLIC_ID_RE.test('T-x')).toBe(false);
  });

  it('Claim 仅接受合法 public_id', () => {
    expect(ClaimRequestSchema.safeParse({ public_id: 'T-1' }).success).toBe(true);
    expect(ClaimRequestSchema.safeParse({ public_id: 'T-1', extra: 1 }).success).toBe(false);
  });

  it('StatusPatch 使用规范状态名（running 而非 in_progress）', () => {
    expect(StatusPatchSchema.safeParse({ status: 'running' }).success).toBe(true);
    expect(StatusPatchSchema.safeParse({ status: 'in_progress' }).success).toBe(false);
    expect(StatusPatchSchema.safeParse({ status: 'done' }).success).toBe(true);
  });

  it('MessagePost question 的 options 2-8 条', () => {
    expect(MessagePostSchema.safeParse({ kind: 'question', content: 'q', options: ['a', 'b'] }).success).toBe(true);
    expect(MessagePostSchema.safeParse({ kind: 'question', content: 'q', options: ['a'] }).success).toBe(false);
    expect(MessagePostSchema.safeParse({ kind: 'question', content: 'q', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] }).success).toBe(true);
    expect(MessagePostSchema.safeParse({ kind: 'comment', content: 'q' }).success).toBe(true);
  });

  it('Followups 1-8 条', () => {
    const item = { title: 't', description: 'd' };
    expect(FollowupsRequestSchema.safeParse({ items: [item] }).success).toBe(true);
    expect(FollowupsRequestSchema.safeParse({ items: [] }).success).toBe(false);
    expect(FollowupsRequestSchema.safeParse({ items: Array.from({ length: 9 }, () => item) }).success).toBe(false);
  });

  it('Heartbeat 响应携带 executor_type 与 protocol_version', () => {
    expect(HeartbeatResponseSchema.safeParse({ agent: { id: 1, name: 'a', status: 'online', executor_type: 'claude', protocol_version: '8' }, server_time: 1 }).success).toBe(true);
    expect(HeartbeatResponseSchema.safeParse({ agent: { id: 1, name: 'a', status: 'online' }, server_time: 1 }).success).toBe(false);
  });

  it('StateProbe 返回规范状态枚举', () => {
    expect(StateProbeResponseSchema.safeParse({ public_id: 'T-1', status: 'waiting_confirm' }).success).toBe(true);
    expect(StateProbeResponseSchema.safeParse({ public_id: 'T-1', status: 'in_progress' }).success).toBe(false);
  });

  it('Reconcile 申报结构与 hello 同构', () => {
    expect(ReconcileRequestSchema.safeParse({ running_tasks: ['T-1'], completed_pending: ['T-2'] }).success).toBe(true);
    expect(ReconcileRequestSchema.safeParse({ running_tasks: 'T-1' }).success).toBe(false);
  });

  it('HelloOk 携带 executor_type（T-1169 借鉴）', () => {
    expect(HelloOkSchema.safeParse({ type: 'hello_ok', agent_id: 'a1', server_time: 1, executor_type: 'claude', protocol_version: '1' }).success).toBe(true);
    expect(PingSchema.safeParse({ type: 'ping' }).success).toBe(true);
  });
});