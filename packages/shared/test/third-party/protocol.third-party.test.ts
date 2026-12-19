/**
 * 第三方独立验收测试——WS 帧 / 轮询 DTO / 用户推送（client-connection §1.3-1.7、§6；architecture §4）。
 *
 * 角度与既有 protocol.test.ts 不同：
 * 1) strict() 全量扫描——每个导出 schema 一个"多余键拒绝"用例 + 嵌套对象 strict 抽查；
 * 2) 长度上限逐字段边界扫描（恰好 N 通过 / N+1 拒绝）；
 * 3) PublicId 正则对抗电池（尾换行、全角、前导零、大小写）；
 * 4) 枚举精确集合核对（StatusPatch/MessagePost.kind/reconcile_reject.reason 等）；
 * 5) 判别联合内帧级 strict 与最小载荷独立重建。
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_DOWN_FRAME,
  AGENT_UP_FRAME,
  AgentCreatedResponseSchema,
  AgentReadySchema,
  AnswerSchema,
  AssignSchema,
  CancelSchema,
  CancelledAckSchema,
  ClaimRequestSchema,
  CompleteSchema,
  CreateTaskRequestSchema,
  DIFF_MAX,
  EventBatchSchema,
  FailSchema,
  FlushDoneSchema,
  FollowupsRequestSchema,
  HeartbeatResponseSchema,
  HelloOkSchema,
  HelloSchema,
  IgnoredSchema,
  LoginRequestSchema,
  LoginResponseSchema,
  MessagePostSchema,
  MessageReplySchema,
  PingSchema,
  PongSchema,
  PUBLIC_ID_RE,
  PublicId,
  ReconcileFrameSchema,
  ReconcilePayloadSchema,
  ReconcileRejectSchema,
  ReconcileRequestSchema,
  RegisterRequestSchema,
  ScheduleRequestSchema,
  StartedSchema,
  StateProbeResponseSchema,
  StatusPatchSchema,
  TASK_STATUSES,
  TEXT_MAX,
  TITLE_MAX,
  TaskListItemSchema,
  USER_PUSH,
  WechatBindSchema,
  WsTicketResponseSchema,
} from '../../src/index.js';

/* 通用合法载荷样例 */
const helloPayload = {
  protocol: 2,
  hostname: 'agent-box-01',
  version: '1.2.3',
  project_id: 3,
  allowed_workdirs: ['/w/one', '/w/two'],
  max_concurrency: 2,
  running_tasks: ['T-10'],
  completed_pending: ['T-11'],
};

/** strict() 全量扫描表：[名称, schema, 最小合法载荷] */
const STRICT_SWEEP: Array<[string, { safeParse(v: unknown): { success: boolean } }, unknown]> = [
  ['HelloSchema', HelloSchema, helloPayload],
  ['StartedSchema', StartedSchema, { type: 'started', task_id: 'T-1', session_id: 's1' }],
  ['EventBatchSchema', EventBatchSchema, { type: 'event_batch', task_id: 'T-1', events: [{ seq: 0, type: 'text', payload: {} }] }],
  ['CompleteSchema', CompleteSchema, { type: 'complete', task_id: 'T-1', session_id: 's1', result: 'r' }],
  ['FailSchema', FailSchema, { type: 'fail', task_id: 'T-1', reason: 'timeout' }],
  ['CancelledAckSchema', CancelledAckSchema, { type: 'cancelled_ack', task_id: 'T-1', killed: false }],
  ['IgnoredSchema', IgnoredSchema, { type: 'ignored', task_id: 'T-1', reason: 'unknown_task' }],
  ['PingSchema', PingSchema, { type: 'ping' }],
  ['AgentReadySchema', AgentReadySchema, { type: 'agent_ready' }],
  ['FlushDoneSchema', FlushDoneSchema, { type: 'flush_done', flushed_events: 7 }],
  ['ReconcileFrameSchema', ReconcileFrameSchema, { type: 'reconcile', running_tasks: [], completed_pending: [] }],
  ['HelloOkSchema', HelloOkSchema, { type: 'hello_ok', agent_id: 'ag-1', server_time: 1700000000, executor_type: 'claude', protocol_version: '2' }],
  ['AssignSchema', AssignSchema, { type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w' }],
  ['CancelSchema', CancelSchema, { type: 'cancel', task_id: 'T-1' }],
  ['AnswerSchema', AnswerSchema, { type: 'answer', task_id: 'T-1', message_id: 9 }],
  ['PongSchema', PongSchema, { type: 'pong' }],
  ['ReconcileRejectSchema', ReconcileRejectSchema, { type: 'reconcile_reject', task_id: 'T-1', reason: 'terminal_state' }],
  ['HeartbeatResponseSchema', HeartbeatResponseSchema, { agent: { id: 1, name: 'a', status: 'online', executor_type: 'claude', protocol_version: '2' }, server_time: 1 }],
  ['TaskListItemSchema', TaskListItemSchema, { public_id: 'T-1', title: 't', status: 'pending', project_id: 1, priority: 'high' }],
  ['ClaimRequestSchema', ClaimRequestSchema, { public_id: 'T-1' }],
  ['StatusPatchSchema', StatusPatchSchema, { status: 'running' }],
  ['MessagePostSchema', MessagePostSchema, { kind: 'comment', content: 'c' }],
  ['FollowupsRequestSchema', FollowupsRequestSchema, { items: [{ title: 't' }] }],
  ['ReconcileRequestSchema', ReconcileRequestSchema, { running_tasks: [], completed_pending: [] }],
  ['StateProbeResponseSchema', StateProbeResponseSchema, { public_id: 'T-1', status: 'running' }],
  ['RegisterRequestSchema', RegisterRequestSchema, { email: 'u@example.com', password: 'password12', name: 'u' }],
  ['LoginRequestSchema', LoginRequestSchema, { email: 'u@example.com', password: 'pw' }],
  ['LoginResponseSchema', LoginResponseSchema, { token: 't'.repeat(20), user: { id: 1, email: 'u@example.com', name: 'u', role: 'user' } }],
  ['WsTicketResponseSchema', WsTicketResponseSchema, { ticket: 'w'.repeat(20), expires_in: 30 }],
  ['WechatBindSchema', WechatBindSchema, { bind_ticket: 'b'.repeat(10) }],
  ['CreateTaskRequestSchema', CreateTaskRequestSchema, { project_id: 1, title: 't' }],
  ['MessageReplySchema', MessageReplySchema, { content: 'r' }],
  ['ScheduleRequestSchema', ScheduleRequestSchema, { name: 'n', cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt_template: 'p', project_id: 1 }],
  ['AgentCreatedResponseSchema', AgentCreatedResponseSchema, { agent: { id: 1, name: 'a', key_mask: 'tr_****', project_id: 1 }, token: 't'.repeat(20) }],
];

describe('strict() 全量扫描：每个导出 schema 拒绝多余键', () => {
  it.each(STRICT_SWEEP)('%s：合法载荷通过', (_name, schema, valid) => {
    expect(schema.safeParse(valid).success, _name).toBe(true);
  });

  it.each(STRICT_SWEEP)('%s：附加多余键被拒绝', (_name, schema, valid) => {
    const evil = { ...(valid as Record<string, unknown>), __tp_junk__: { evil: true } };
    expect(schema.safeParse(evil).success, _name).toBe(false);
  });

  it('嵌套对象同样 strict（逐层抽查）', () => {
    expect(CompleteSchema.safeParse({ type: 'complete', task_id: 'T-1', session_id: 's', result: 'r', commits: [{ sha: 'abcdef1', message: 'm', junk: 1 }] }).success).toBe(false);
    expect(EventBatchSchema.safeParse({ type: 'event_batch', task_id: 'T-1', events: [{ seq: 0, type: 'text', payload: {}, junk: 1 }] }).success).toBe(false);
    expect(FollowupsRequestSchema.safeParse({ items: [{ title: 't', junk: 1 }] }).success).toBe(false);
    expect(HeartbeatResponseSchema.safeParse({ agent: { id: 1, name: 'a', status: 'online', executor_type: 'claude', protocol_version: '2', junk: 1 }, server_time: 1 }).success).toBe(false);
    expect(LoginResponseSchema.safeParse({ token: 't'.repeat(20), user: { id: 1, email: 'u@example.com', name: 'u', role: 'user', junk: 1 } }).success).toBe(false);
    expect(AgentCreatedResponseSchema.safeParse({ agent: { id: 1, name: 'a', key_mask: 'm', project_id: 1, junk: 1 }, token: 't'.repeat(20) }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'task.created', task: { id: 1, public_id: 'T-1', title: 't', status: 'pending', junk: 1 } }).success).toBe(false);
    expect(AGENT_UP_FRAME.safeParse({ ...helloPayload, type: 'hello', junk: 1 }).success).toBe(false);
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w', junk: 1 }).success).toBe(false);
  });

  it('判别联合层面：帧类型正确但携带多余键仍被拒绝', () => {
    expect(AGENT_UP_FRAME.safeParse({ type: 'ping', junk: 1 }).success).toBe(false);
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'pong', junk: 1 }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'task.status', task_id: 'T-1', status: 'running', junk: 1 }).success).toBe(false);
  });
});

describe('长度上限边界扫描（恰好 N 通过 / N+1 拒绝）', () => {
  it('AssignSchema：prompt=TEXT_MAX、workdir=4096、session_id=64', () => {
    const base = { type: 'assign', task_id: 'T-1', workdir: '/w' };
    expect(AssignSchema.safeParse({ ...base, prompt: 'p'.repeat(TEXT_MAX) }).success).toBe(true);
    expect(AssignSchema.safeParse({ ...base, prompt: 'p'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(AssignSchema.safeParse({ ...base, prompt: 'p', workdir: '/w'.padEnd(4096, 'x') }).success).toBe(true);
    expect(AssignSchema.safeParse({ ...base, prompt: 'p', workdir: '/w'.padEnd(4097, 'x') }).success).toBe(false);
    expect(AssignSchema.safeParse({ ...base, prompt: 'p', session_id: 's'.repeat(64) }).success).toBe(true);
    expect(AssignSchema.safeParse({ ...base, prompt: 'p', session_id: 's'.repeat(65) }).success).toBe(false);
    expect(AssignSchema.safeParse({ ...base, prompt: 'p', session_id: '' }).success).toBe(false);
    expect(AssignSchema.safeParse({ ...base, prompt: '' }).success).toBe(false);
  });

  it('CompleteSchema：result=TEXT_MAX、diff=DIFF_MAX、commits message=500、sha 7..64、commits ≤200', () => {
    const base = { type: 'complete', task_id: 'T-1', session_id: 's', result: 'r' };
    expect(CompleteSchema.safeParse({ ...base, result: 'r'.repeat(TEXT_MAX) }).success).toBe(true);
    expect(CompleteSchema.safeParse({ ...base, result: 'r'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(CompleteSchema.safeParse({ ...base, diff: 'd'.repeat(DIFF_MAX) }).success).toBe(true);
    expect(CompleteSchema.safeParse({ ...base, diff: 'd'.repeat(DIFF_MAX + 1) }).success).toBe(false);
    expect(CompleteSchema.safeParse({ ...base, commits: [{ sha: 'abcdef1', message: 'm'.repeat(500) }] }).success).toBe(true);
    expect(CompleteSchema.safeParse({ ...base, commits: [{ sha: 'abcdef1', message: 'm'.repeat(501) }] }).success).toBe(false);
    expect(CompleteSchema.safeParse({ ...base, commits: [{ sha: 'a'.repeat(6), message: 'm' }] }).success).toBe(false);
    expect(CompleteSchema.safeParse({ ...base, commits: [{ sha: 'a'.repeat(64), message: 'm' }] }).success).toBe(true);
    expect(CompleteSchema.safeParse({ ...base, commits: [{ sha: 'a'.repeat(65), message: 'm' }] }).success).toBe(false);
    const many = Array.from({ length: 200 }, () => ({ sha: 'abcdef1', message: 'm' }));
    expect(CompleteSchema.safeParse({ ...base, commits: many }).success).toBe(true);
    expect(CompleteSchema.safeParse({ ...base, commits: [...many, { sha: 'abcdef1', message: 'm' }] }).success).toBe(false);
    expect(CompleteSchema.safeParse({ type: 'complete', task_id: 'T-1', session_id: 's' }).success).toBe(false); // result 必填
  });

  it('HelloSchema：hostname=255、version=50、workdirs 条目 4096/数组 64、申报数组 1000、concurrency 1..8', () => {
    expect(HelloSchema.safeParse({ ...helloPayload, hostname: 'h'.repeat(255) }).success).toBe(true);
    expect(HelloSchema.safeParse({ ...helloPayload, hostname: 'h'.repeat(256) }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, version: 'v'.repeat(50) }).success).toBe(true);
    expect(HelloSchema.safeParse({ ...helloPayload, version: 'v'.repeat(51) }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, allowed_workdirs: ['/w'.padEnd(4096, 'x')] }).success).toBe(true);
    expect(HelloSchema.safeParse({ ...helloPayload, allowed_workdirs: ['/w'.padEnd(4097, 'x')] }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, allowed_workdirs: Array.from({ length: 64 }, (_, i) => `/w${i}`) }).success).toBe(true);
    expect(HelloSchema.safeParse({ ...helloPayload, allowed_workdirs: Array.from({ length: 65 }, (_, i) => `/w${i}`) }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, running_tasks: Array.from({ length: 1000 }, (_, i) => `T-${i}`) }).success).toBe(true);
    expect(HelloSchema.safeParse({ ...helloPayload, running_tasks: Array.from({ length: 1001 }, (_, i) => `T-${i}`) }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, max_concurrency: 8 }).success).toBe(true);
    expect(HelloSchema.safeParse({ ...helloPayload, max_concurrency: 9 }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, max_concurrency: 0 }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, protocol: 0 }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, protocol: 1.5 }).success).toBe(false);
    expect(HelloSchema.safeParse({ ...helloPayload, project_id: -1 }).success).toBe(false);
  });

  it('HelloOk/Answer/Fail：agent_id=64、protocol_version=20、option=300、detail=TEXT_MAX', () => {
    expect(HelloOkSchema.safeParse({ type: 'hello_ok', agent_id: 'a'.repeat(64), server_time: 1, executor_type: 'claude', protocol_version: 'v'.repeat(20) }).success).toBe(true);
    expect(HelloOkSchema.safeParse({ type: 'hello_ok', agent_id: 'a'.repeat(65), server_time: 1, executor_type: 'claude', protocol_version: '2' }).success).toBe(false);
    expect(HelloOkSchema.safeParse({ type: 'hello_ok', agent_id: 'a', server_time: 1, executor_type: 'claude', protocol_version: 'v'.repeat(21) }).success).toBe(false);
    expect(AnswerSchema.safeParse({ type: 'answer', task_id: 'T-1', message_id: 0, option: 'o'.repeat(300) }).success).toBe(true);
    expect(AnswerSchema.safeParse({ type: 'answer', task_id: 'T-1', message_id: 0, option: 'o'.repeat(301) }).success).toBe(false);
    expect(AnswerSchema.safeParse({ type: 'answer', task_id: 'T-1', message_id: -1 }).success).toBe(false);
    expect(FailSchema.safeParse({ type: 'fail', task_id: 'T-1', reason: 'timeout', detail: 'd'.repeat(TEXT_MAX) }).success).toBe(true);
    expect(FailSchema.safeParse({ type: 'fail', task_id: 'T-1', reason: 'timeout', detail: 'd'.repeat(TEXT_MAX + 1) }).success).toBe(false);
  });

  it('轮询 DTO：TaskListItem title=500/priority 枚举（G7 闭环）、MessagePost content/options、Followups title=500/desc=TEXT_MAX', () => {
    expect(TaskListItemSchema.safeParse({ public_id: 'T-1', title: 't'.repeat(500), status: 'pending', project_id: 1, priority: 'high' }).success).toBe(true);
    expect(TaskListItemSchema.safeParse({ public_id: 'T-1', title: 't'.repeat(501), status: 'pending', project_id: 1, priority: 'high' }).success).toBe(false);
    // G7 闭环：priority 改用 PRIORITIES 枚举，宽松字符串拒绝（原钉住 ≤20 字符串通过）
    expect(TaskListItemSchema.safeParse({ public_id: 'T-1', title: 't', status: 'pending', project_id: 1, priority: 'not-a-real-priority' }).success).toBe(false);
    expect(TaskListItemSchema.safeParse({ public_id: 'T-1', title: 't', status: 'pending', project_id: 1, priority: 'p'.repeat(20) }).success).toBe(false);
    expect(MessagePostSchema.safeParse({ kind: 'comment', content: 'c'.repeat(TEXT_MAX) }).success).toBe(true);
    expect(MessagePostSchema.safeParse({ kind: 'comment', content: 'c'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(MessagePostSchema.safeParse({ kind: 'comment', content: '' }).success).toBe(false);
    expect(MessagePostSchema.safeParse({ kind: 'question', content: 'q', options: ['o'.repeat(300), 'o'.repeat(300)] }).success).toBe(true);
    expect(MessagePostSchema.safeParse({ kind: 'question', content: 'q', options: ['o'.repeat(301), 'b'] }).success).toBe(false);
    expect(FollowupsRequestSchema.safeParse({ items: [{ title: 't'.repeat(500) }] }).success).toBe(true);
    expect(FollowupsRequestSchema.safeParse({ items: [{ title: 't'.repeat(501) }] }).success).toBe(false);
    expect(FollowupsRequestSchema.safeParse({ items: [{ title: 't', description: 'd'.repeat(TEXT_MAX) }] }).success).toBe(true);
    expect(FollowupsRequestSchema.safeParse({ items: [{ title: 't', description: 'd'.repeat(TEXT_MAX + 1) }] }).success).toBe(false);
    expect(FollowupsRequestSchema.safeParse({ items: [{ title: '' }] }).success).toBe(false);
  });

  it('Heartbeat 响应：agent.name=200、docs_url=500（可选）', () => {
    const agent = (over: Record<string, unknown> = {}) => ({ id: 1, name: 'a'.repeat(200), status: 'online', executor_type: 'claude', protocol_version: '2', ...over });
    expect(HeartbeatResponseSchema.safeParse({ agent: agent(), server_time: 1 }).success).toBe(true);
    expect(HeartbeatResponseSchema.safeParse({ agent: agent({ name: 'a'.repeat(201) }), server_time: 1 }).success).toBe(false);
    expect(HeartbeatResponseSchema.safeParse({ agent: agent({ docs_url: 'u'.repeat(500) }), server_time: 1 }).success).toBe(true);
    expect(HeartbeatResponseSchema.safeParse({ agent: agent({ docs_url: 'u'.repeat(501) }), server_time: 1 }).success).toBe(false);
    const { executor_type: _drop, ...noExec } = agent();
    expect(HeartbeatResponseSchema.safeParse({ agent: noExec, server_time: 1 }).success).toBe(false); // executor_type 必填（§1.7 响应带 executor_type/protocol/docs）
  });

  it('REST DTO：CreateTask/MessageReply/Schedule/Register/Login/ticket/AgentCreated 边界', () => {
    expect(CreateTaskRequestSchema.safeParse({ project_id: 1, title: 't'.repeat(TITLE_MAX) }).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ project_id: 1, title: 't'.repeat(TITLE_MAX + 1) }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ project_id: 1, title: 't', description: 'd'.repeat(TEXT_MAX) }).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ project_id: 1, title: 't', description: 'd'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(MessageReplySchema.safeParse({ content: 'c'.repeat(TEXT_MAX), option: 'o'.repeat(300) }).success).toBe(true);
    expect(MessageReplySchema.safeParse({ content: 'c'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(MessageReplySchema.safeParse({ content: 'c', option: 'o'.repeat(301) }).success).toBe(false);
    const sched = { name: 'n'.repeat(200), cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt_template: 'p', project_id: 1 };
    expect(ScheduleRequestSchema.safeParse(sched).success).toBe(true);
    expect(ScheduleRequestSchema.safeParse({ ...sched, name: 'n'.repeat(201) }).success).toBe(false);
    expect(ScheduleRequestSchema.safeParse({ ...sched, timezone: 'z'.repeat(101) }).success).toBe(false);
    expect(ScheduleRequestSchema.safeParse({ ...sched, prompt_template: 'p'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(RegisterRequestSchema.safeParse({ email: 'u@example.com', password: 'p'.repeat(10), name: 'n' }).success).toBe(true);
    expect(RegisterRequestSchema.safeParse({ email: 'u@example.com', password: 'p'.repeat(9), name: 'n' }).success).toBe(false);
    expect(RegisterRequestSchema.safeParse({ email: 'u@example.com', password: 'p'.repeat(128), name: 'n' }).success).toBe(true);
    expect(RegisterRequestSchema.safeParse({ email: 'u@example.com', password: 'p'.repeat(129), name: 'n' }).success).toBe(false);
    expect(RegisterRequestSchema.safeParse({ email: 'u@example.com', password: 'p'.repeat(10), name: 'n'.repeat(101) }).success).toBe(false);
    expect(LoginResponseSchema.safeParse({ token: 't'.repeat(2048), user: { id: 1, email: 'u@example.com', name: 'u', role: 'admin' } }).success).toBe(true);
    expect(LoginResponseSchema.safeParse({ token: 't'.repeat(2049), user: { id: 1, email: 'u@example.com', name: 'u', role: 'admin' } }).success).toBe(false);
    expect(WsTicketResponseSchema.safeParse({ ticket: 'w'.repeat(200), expires_in: 30 }).success).toBe(true);
    expect(WsTicketResponseSchema.safeParse({ ticket: 'w'.repeat(201), expires_in: 30 }).success).toBe(false);
    expect(WsTicketResponseSchema.safeParse({ ticket: 'w'.repeat(19), expires_in: 30 }).success).toBe(false);
    expect(AgentCreatedResponseSchema.safeParse({ agent: { id: 1, name: 'a', key_mask: 'k'.repeat(64), project_id: 1 }, token: 't'.repeat(200) }).success).toBe(true);
    expect(AgentCreatedResponseSchema.safeParse({ agent: { id: 1, name: 'a', key_mask: 'k'.repeat(65), project_id: 1 }, token: 't'.repeat(200) }).success).toBe(false);
    expect(AgentCreatedResponseSchema.safeParse({ agent: { id: 1, name: 'a', key_mask: 'k', project_id: 1 }, token: 't'.repeat(201) }).success).toBe(false);
  });

  it('EventBatch：events 0/1/50/51、seq 非负整数', () => {
    const ev = (seq: number) => ({ seq, type: 'text', payload: { t: 'x' } });
    const frame = (events: unknown[]) => ({ type: 'event_batch', task_id: 'T-1', events });
    expect(EventBatchSchema.safeParse(frame([])).success).toBe(false);
    expect(EventBatchSchema.safeParse(frame([ev(0)])).success).toBe(true);
    expect(EventBatchSchema.safeParse(frame(Array.from({ length: 50 }, (_, i) => ev(i)))).success).toBe(true);
    expect(EventBatchSchema.safeParse(frame(Array.from({ length: 51 }, (_, i) => ev(i)))).success).toBe(false);
    expect(EventBatchSchema.safeParse(frame([{ seq: -1, type: 'text', payload: {} }])).success).toBe(false);
    expect(EventBatchSchema.safeParse(frame([{ seq: 0.5, type: 'text', payload: {} }])).success).toBe(false);
    expect(EventBatchSchema.safeParse({ type: 'event_batch', task_id: 'T-1' }).success).toBe(false);
  });
});

describe('PublicId 对抗电池', () => {
  it('合法：T-数字（1-9 位）；前导零允许（钉住当前正则语义）', () => {
    for (const id of ['T-1', 'T-9', 'T-123456789', 'T-007']) {
      expect(PUBLIC_ID_RE.test(id), id).toBe(true);
      expect(PublicId.safeParse(id).success, id).toBe(true);
    }
  });

  it('非法：空/前缀变体/大小写/10 位/尾随空白与换行/全角/下划线', () => {
    for (const bad of ['T-', 'T-1234567890', 't-1', 'T-x', '', ' T-1', 'T-1 ', 'T-1\n', '\nT-1', 'T_1', 'TT-1', 'T--1', '-1', 'T+1', 'T-1a', '１-1', 'TASK-1']) {
      expect(PUBLIC_ID_RE.test(bad), JSON.stringify(bad)).toBe(false);
      expect(PublicId.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(PublicId.safeParse(123).success).toBe(false);
  });

  it('引用 public_id 的所有 DTO 均执行同一格式校验', () => {
    expect(ClaimRequestSchema.safeParse({ public_id: 'nope' }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ project_id: 1, title: 't', followup_of: 'nope' }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ project_id: 1, title: 't', parent_source: 'T-1' }).success).toBe(true);
    expect(ReconcileRequestSchema.safeParse({ running_tasks: ['nope'], completed_pending: [] }).success).toBe(false);
    expect(StateProbeResponseSchema.safeParse({ public_id: 'nope', status: 'running' }).success).toBe(false);
    expect(StartedSchema.safeParse({ type: 'started', task_id: 'nope', session_id: 's' }).success).toBe(false);
  });
});

describe('枚举精确集合核对', () => {
  it('StatusPatch 只接受 4 个可上报状态（规范名，无 in_progress 之类旧名）', () => {
    for (const s of ['running', 'waiting_confirm', 'done', 'failed']) {
      expect(StatusPatchSchema.safeParse({ status: s }).success, s).toBe(true);
    }
    for (const s of ['pending', 'assigned', 'cancelled', 'interrupted', 'in_progress', 'RUNNING', '']) {
      expect(StatusPatchSchema.safeParse({ status: s }).success, s).toBe(false);
    }
  });

  it('MessagePost.kind = comment/question/result（status 不在 agent 可发集合——钉住并记录报告）', () => {
    for (const k of ['comment', 'question', 'result']) {
      expect(MessagePostSchema.safeParse({ kind: k, content: 'c' }).success, k).toBe(true);
    }
    for (const k of ['status', 'Status', 'system', '']) {
      expect(MessagePostSchema.safeParse({ kind: k, content: 'c' }).success, k).toBe(false);
    }
  });

  it('MessagePost.options 边界：缺省/2/8 通过，1/9 拒绝；options 不强制绑定 kind=question（记录）', () => {
    expect(MessagePostSchema.safeParse({ kind: 'comment', content: 'c', options: ['a', 'b'] }).success).toBe(true);
    expect(MessagePostSchema.safeParse({ kind: 'question', content: 'q', options: ['a'] }).success).toBe(false);
    expect(MessagePostSchema.safeParse({ kind: 'question', content: 'q', options: Array.from({ length: 8 }, (_, i) => `o${i}`) }).success).toBe(true);
    expect(MessagePostSchema.safeParse({ kind: 'question', content: 'q', options: Array.from({ length: 9 }, (_, i) => `o${i}`) }).success).toBe(false);
  });

  it('Followups items 边界：1/8 通过，0/9 拒绝', () => {
    const item = { title: 't' };
    expect(FollowupsRequestSchema.safeParse({ items: [item] }).success).toBe(true);
    expect(FollowupsRequestSchema.safeParse({ items: Array.from({ length: 8 }, () => item) }).success).toBe(true);
    expect(FollowupsRequestSchema.safeParse({ items: [] }).success).toBe(false);
    expect(FollowupsRequestSchema.safeParse({ items: Array.from({ length: 9 }, () => item) }).success).toBe(false);
  });

  it('Fail.reason / Ignored.reason / ReconcileReject.reason 枚举', () => {
    for (const r of ['workdir_not_allowed', 'workdir_dirty', 'timeout', 'budget_exceeded', 'resume_not_found', 'split_failed']) {
      expect(FailSchema.safeParse({ type: 'fail', task_id: 'T-1', reason: r }).success, r).toBe(true);
    }
    expect(FailSchema.safeParse({ type: 'fail', task_id: 'T-1', reason: 'budget' }).success).toBe(false); // 文档 §6 字面为 budget——命名分歧记录报告（G6）
    expect(FailSchema.safeParse({ type: 'fail', task_id: 'T-1', reason: 'nope' }).success).toBe(false);
    for (const r of ['already_running', 'terminal_state', 'unknown_task']) {
      expect(IgnoredSchema.safeParse({ type: 'ignored', task_id: 'T-1', reason: r }).success, r).toBe(true);
    }
    expect(IgnoredSchema.safeParse({ type: 'ignored', task_id: 'T-1', reason: 'nope' }).success).toBe(false);
    for (const r of ['terminal_state', 'not_found', 'ownership_mismatch']) {
      expect(ReconcileRejectSchema.safeParse({ type: 'reconcile_reject', task_id: 'T-1', reason: r }).success, r).toBe(true);
    }
    expect(ReconcileRejectSchema.safeParse({ type: 'reconcile_reject', task_id: 'T-1', reason: 'nope' }).success).toBe(false);
  });

  it('WechatBind 拒绝 openid（永不客户端传入）与非法 bind_ticket', () => {
    expect(WechatBindSchema.safeParse({ bind_ticket: 'b'.repeat(10) }).success).toBe(true);
    expect(WechatBindSchema.safeParse({ bind_ticket: 'b'.repeat(9) }).success).toBe(false);
    expect(WechatBindSchema.safeParse({ bind_ticket: 'b'.repeat(10), openid: 'o' }).success).toBe(false);
    expect(WechatBindSchema.safeParse({}).success).toBe(false);
  });

  it('CreateTask 拒绝 permission_mode（v2.2 定案：Agent 本地配置 only）', () => {
    expect(CreateTaskRequestSchema.safeParse({ project_id: 1, title: 't', permission_mode: 'bypass' }).success).toBe(false);
    expect(AssignSchema.safeParse({ type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w', permission_mode: 'bypass' }).success).toBe(false);
  });
});

describe('判别联合：帧穷举与最小载荷', () => {
  const upMinimal: Record<string, unknown> = {
    hello: { ...helloPayload, type: 'hello' },
    started: { type: 'started', task_id: 'T-2', session_id: 'sid-2' },
    event_batch: { type: 'event_batch', task_id: 'T-2', events: [{ seq: 3, type: 'tool_use', payload: { k: 'v' } }] },
    complete: { type: 'complete', task_id: 'T-2', session_id: 'sid-2', result: 'r', cost_usd: 0.5, model_usage: { m: 1 }, num_turns: 2, diff: 'd', commits: [{ sha: 'abcdef1', message: 'm' }] },
    fail: { type: 'fail', task_id: 'T-2', reason: 'budget_exceeded' },
    cancelled_ack: { type: 'cancelled_ack', task_id: 'T-2', killed: true },
    ignored: { type: 'ignored', task_id: 'T-2', reason: 'already_running' },
    ping: { type: 'ping' },
    agent_ready: { type: 'agent_ready' },
    flush_done: { type: 'flush_done', flushed_events: 0 },
    reconcile: { type: 'reconcile', running_tasks: ['T-2'], completed_pending: [] },
  };

  it('上行 11 帧各以最小合法载荷通过（client-connection §6 穷举清单）', () => {
    expect(Object.keys(upMinimal)).toHaveLength(11);
    for (const [t, payload] of Object.entries(upMinimal)) {
      expect(AGENT_UP_FRAME.safeParse(payload).success, t).toBe(true);
    }
  });

  it('上行未知 type / 缺字段 / hello 缺申报字段均拒绝', () => {
    expect(AGENT_UP_FRAME.safeParse({ type: 'nope' }).success).toBe(false);
    expect(AGENT_UP_FRAME.safeParse({}).success).toBe(false);
    const { completed_pending: _drop, ...helloNoCp } = helloPayload as Record<string, unknown>;
    expect(AGENT_UP_FRAME.safeParse({ ...helloNoCp, type: 'hello' }).success).toBe(false);
    expect(AGENT_UP_FRAME.safeParse({ type: 'started', task_id: 'T-1' }).success).toBe(false); // session_id 必填（早回传）
    expect(AGENT_UP_FRAME.safeParse({ type: 'flush_done' }).success).toBe(false);
  });

  it('下行 6 帧通过；assign/cancel/answer/reconcile_reject/hello_ok/pong 最小载荷', () => {
    const downMinimal: Record<string, unknown> = {
      hello_ok: { type: 'hello_ok', agent_id: 'ag-1', server_time: 1, executor_type: 'claude', protocol_version: '2' },
      assign: { type: 'assign', task_id: 'T-3', prompt: 'p', workdir: '/w', session_id: 'sid', timeout_s: 600, max_budget_usd: 1.5 },
      cancel: { type: 'cancel', task_id: 'T-3' },
      answer: { type: 'answer', task_id: 'T-3', message_id: 4, option: 'o' },
      pong: { type: 'pong' },
      reconcile_reject: { type: 'reconcile_reject', task_id: 'T-3', reason: 'not_found' },
    };
    expect(Object.keys(downMinimal)).toHaveLength(6);
    for (const [t, payload] of Object.entries(downMinimal)) {
      expect(AGENT_DOWN_FRAME.safeParse(payload).success, t).toBe(true);
    }
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'nope' }).success).toBe(false);
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'assign', task_id: 'T-3', prompt: 'p' }).success).toBe(false); // workdir 必填
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'answer', task_id: 'T-3' }).success).toBe(false); // message_id 必填
  });

  it('ReconcileFrame 与 ReconcilePayload 同构；ReconcileRequest=轮询申报同形状', () => {
    const samples = [
      { running_tasks: [], completed_pending: [] },
      { running_tasks: ['T-1'], completed_pending: ['T-2', 'T-3'] },
      { running_tasks: ['bad'], completed_pending: [] },
      { running_tasks: 'T-1', completed_pending: [] },
    ];
    for (const s of samples) {
      expect(ReconcileFrameSchema.safeParse({ ...s, type: 'reconcile' }).success).toBe(ReconcileRequestSchema.safeParse(s).success);
      expect(ReconcilePayloadSchema.safeParse(s).success).toBe(ReconcileRequestSchema.safeParse(s).success);
    }
  });

  it('Complete wire 字段名钉住（session_id/result/cost_usd/model_usage/diff/commits）；列名映射表缺失记录报告（G4）', () => {
    const parsed = CompleteSchema.parse({
      type: 'complete', task_id: 'T-1', session_id: 's', result: 'r',
      cost_usd: 1, model_usage: {}, num_turns: 1, diff: 'd', commits: [{ sha: 'abcdef1', message: 'm' }],
    });
    expect(Object.keys(parsed).sort()).toEqual(['commits', 'cost_usd', 'diff', 'model_usage', 'num_turns', 'result', 'session_id', 'task_id', 'type']);
    // 文档 §6 wire↔列映射：result↔result_summary、cost↔cost_usd、model_usage↔model_usage_json、diff↔diff_snapshot、commits↔commits_json
    // shared 未导出任何映射表/列名常量——本断言仅钉住 wire 侧；映射缺口在验收报告列为阻塞项
    expect('result_summary' in parsed).toBe(false);
  });

  it('用户推送 7 事件：最小载荷通过 + 非法状态/ID 拒绝 + 多余键拒绝', () => {
    const pushMinimal: Record<string, unknown> = {
      'task.created': { type: 'task.created', task: { id: 1, public_id: 'T-1', title: 't', status: 'pending' } },
      'task.status': { type: 'task.status', task_id: 'T-1', status: 'done' },
      'task.message': { type: 'task.message', task_id: 'T-1', message: { id: 2, kind: 'question', content: 'c', author_type: 'agent' } },
      'task.event': { type: 'task.event', task_id: 'T-1', seq: 0, event_type: 'gap', payload: {} },
      'task.artifact': { type: 'task.artifact', task_id: 'T-1', artifact: { id: 3, filename: 'f.png', kind: 'screenshot', size: 100 } },
      'agent.status': { type: 'agent.status', agent_id: 'ag-1', status: 'offline', last_seen_at: null },
      'schedule.fired': { type: 'schedule.fired', schedule_id: 1, task_id: 'T-1' },
    };
    expect(Object.keys(pushMinimal)).toHaveLength(7);
    for (const [t, payload] of Object.entries(pushMinimal)) {
      expect(USER_PUSH.safeParse(payload).success, t).toBe(true);
    }
    expect(USER_PUSH.safeParse({ type: 'task.bogus' }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'task.status', task_id: 'T-1', status: 'in_progress' }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'task.status', task_id: 'T-1', status: 'waiting_confirm' }).success).toBe(true);
    expect(USER_PUSH.safeParse({ type: 'schedule.fired', schedule_id: 1, task_id: 'nope' }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'agent.status', agent_id: 'ag-1', status: 'offline', last_seen_at: '2026-12-19T00:00:00Z' }).success).toBe(true);
    // 8 个规范状态都能出现在 task.created/task.status 推送中
    for (const s of TASK_STATUSES) {
      expect(USER_PUSH.safeParse({ type: 'task.status', task_id: 'T-1', status: s }).success, s).toBe(true);
    }
  });
});

describe('轮询降级 DTO 语义抽查（§1.7 十二端点中已交付部分）', () => {
  it('StateProbe 覆盖全部 8 个规范状态（取消探针需可见 interrupted/cancelled 等）', () => {
    for (const s of TASK_STATUSES) {
      expect(StateProbeResponseSchema.safeParse({ public_id: 'T-1', status: s }).success, s).toBe(true);
    }
    expect(StateProbeResponseSchema.safeParse({ public_id: 'T-1', status: 'in_progress' }).success).toBe(false);
  });

  it('Claim 原子认领载荷：仅 public_id；多余键/缺失拒绝', () => {
    expect(ClaimRequestSchema.safeParse({ public_id: 'T-123456789' }).success).toBe(true);
    expect(ClaimRequestSchema.safeParse({}).success).toBe(false);
    expect(ClaimRequestSchema.safeParse({ public_id: 'T-1', force: true }).success).toBe(false);
  });

  it('Heartbeat 响应状态枚举 online/offline；executor_type 仅 claude（v1）', () => {
    const base = { agent: { id: 1, name: 'a', status: 'online', executor_type: 'claude', protocol_version: '2' }, server_time: 1 };
    expect(HeartbeatResponseSchema.safeParse(base).success).toBe(true);
    expect(HeartbeatResponseSchema.safeParse({ ...base, agent: { ...base.agent, status: 'busy' } }).success).toBe(false);
    expect(HeartbeatResponseSchema.safeParse({ ...base, agent: { ...base.agent, executor_type: 'gpt' } }).success).toBe(false);
  });
});