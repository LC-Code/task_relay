/**
 * 需求沟通聊天协议/DTO 契约测试（创建任务前与 Agent 澄清需求）。
 * 约束：USER_PUSH 钉死 7 个（doc-alignment 漂移锁）→ 聊天不新增推送帧，更新走 REST 轮询 DTO。
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_DOWN_FRAME,
  AGENT_UP_FRAME,
  ChatAssignSchema,
  ChatCancelSchema,
  ChatCancelledSchema,
  ChatFailSchema,
  AssignSchema,
  ChatMessagePostSchema,
  ChatMessageSchema,
  TaskInjectAckSchema,
  TaskInjectSchema,
  TASK_INJECT_ACK_STATES,
  ChatReplySchema,
  ChatSessionResponseSchema,
  ChatSessionSchema,
  ChatSummarySchema,
  CHAT_FAIL_REASONS,
  CHAT_MESSAGE_KINDS,
  CHAT_ROLES,
  CHAT_SESSION_STATUSES,
  CHAT_TEXT_MAX,
  CHAT_TURN_STATUSES,
  CHAT_INJECT_STATES,
  CHAT_INJECT_VERDICTS,
  OPTIONS_MAX,
  ChatInjectConfirmRequestSchema,
  CreateChatSessionRequestSchema,
  CreateTaskRequestSchema,
  TEXT_MAX,
  TITLE_MAX,
  USER_PUSH,
} from '../src/index.js';

describe('聊天 WS 帧（chat_assign 下行 / chat_reply+chat_fail 上行）', () => {
  const assignMinimal = { type: 'chat_assign', chat_id: 3, message_id: 7, prompt: 'p', workdir: '/w' };
  const replyMinimal = { type: 'chat_reply', chat_id: 3, message_id: 7, session_id: 'sid-1', result: 'r' };
  const failMinimal = { type: 'chat_fail', chat_id: 3, message_id: 7, reason: 'timeout' };

  it('最小合法载荷通过独立 schema 与所属联合', () => {
    expect(ChatAssignSchema.safeParse(assignMinimal).success).toBe(true);
    expect(ChatReplySchema.safeParse(replyMinimal).success).toBe(true);
    expect(ChatFailSchema.safeParse(failMinimal).success).toBe(true);
    expect(AGENT_DOWN_FRAME.safeParse(assignMinimal).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse(replyMinimal).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse(failMinimal).success).toBe(true);
  });

  it('chat_assign 边界：chat_id/message_id 正整数、prompt 非空 ≤TEXT_MAX、workdir 必填、session_id/timeout_s 可选', () => {
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, chat_id: 0 }).success).toBe(false);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, message_id: -1 }).success).toBe(false);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, prompt: '' }).success).toBe(false);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, prompt: 'p'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, workdir: '' }).success).toBe(false);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, session_id: 'sid', timeout_s: 300 }).success).toBe(true);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, junk: 1 }).success).toBe(false);
  });

  it('chat_assign images：可选图片元数据（≤3 张，仅元数据不内联内容——绕开 1MB WS 帧上限）', () => {
    const images = [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 123 }];
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, images }).success).toBe(true);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, images: [] }).success).toBe(true);
    expect(
      ChatAssignSchema.safeParse({
        ...assignMinimal,
        images: [1, 2, 3, 4].map((id) => ({ id, filename: 'a.png', mime_type: 'image/png', size: 1 })),
      }).success,
    ).toBe(false);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, images: [{ id: 1, filename: 'a.png', data: 'base64…' }] }).success).toBe(false);
    expect(ChatAssignSchema.safeParse({ ...assignMinimal, images: [{ id: 0, filename: 'a.png', mime_type: 'image/png', size: 1 }] }).success).toBe(
      false,
    );
  });

  it('chat_reply 边界：session_id/result 必填非空、result ≤TEXT_MAX、cost_usd/num_turns 可选', () => {
    expect(ChatReplySchema.safeParse({ ...replyMinimal, result: '' }).success).toBe(false);
    expect(ChatReplySchema.safeParse({ ...replyMinimal, session_id: '' }).success).toBe(false);
    expect(ChatReplySchema.safeParse({ ...replyMinimal, result: 'r'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(ChatReplySchema.safeParse({ ...replyMinimal, cost_usd: 0.3, num_turns: 2 }).success).toBe(true);
    expect(ChatReplySchema.safeParse({ ...replyMinimal, junk: 1 }).success).toBe(false);
  });

  it('chat_reply 增 question/options（T-116：可选提问结构；缺省普通回合格局不变）', () => {
    expect(ChatReplySchema.safeParse({ ...replyMinimal, question: '用哪种蓝色基调？' }).success).toBe(true);
    expect(
      ChatReplySchema.safeParse({ ...replyMinimal, question: 'q?', options: ['深蓝', '藏蓝'] }).success,
    ).toBe(true);
    // 选项形状钉死：非字符串数组/空串选项/超 OPTIONS_MAX 项拒收
    expect(ChatReplySchema.safeParse({ ...replyMinimal, question: 'q?', options: '深蓝' }).success).toBe(false);
    expect(ChatReplySchema.safeParse({ ...replyMinimal, question: 'q?', options: [''] }).success).toBe(false);
    expect(
      ChatReplySchema.safeParse({
        ...replyMinimal,
        question: 'q?',
        options: Array.from({ length: OPTIONS_MAX + 1 }, (_, i) => `o${i}`),
      }).success,
    ).toBe(false);
    // question 空串拒收；result 与 question 独立（question 不替代 result）
    expect(ChatReplySchema.safeParse({ ...replyMinimal, question: '' }).success).toBe(false);
    expect(ChatReplySchema.safeParse({ ...replyMinimal, options: ['a', 'b'] }).success).toBe(true); // 无 question 仅 options 仍合法（hub 忽略）
    expect(ChatReplySchema.safeParse({ ...replyMinimal, junk: 1 }).success).toBe(false);
  });

  it('chat_fail 边界：reason 限定 CHAT_FAIL_REASONS 枚举、detail 可选', () => {
    for (const r of CHAT_FAIL_REASONS) {
      expect(ChatFailSchema.safeParse({ ...failMinimal, reason: r }).success).toBe(true);
    }
    expect(ChatFailSchema.safeParse({ ...failMinimal, reason: 'nope' }).success).toBe(false);
    expect(ChatFailSchema.safeParse({ ...failMinimal, detail: 'x'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(ChatFailSchema.safeParse({ ...failMinimal, detail: 'boom' }).success).toBe(true);
  });

  it('chat_cancel 下行（T-137）：chat_id/message_id 正整数、多余键拒收、入 AGENT_DOWN_FRAME 联合', () => {
    const minimal = { type: 'chat_cancel', chat_id: 3, message_id: 7 };
    expect(ChatCancelSchema.safeParse(minimal).success).toBe(true);
    expect(AGENT_DOWN_FRAME.safeParse(minimal).success).toBe(true);
    expect(ChatCancelSchema.safeParse({ ...minimal, chat_id: 0 }).success).toBe(false);
    expect(ChatCancelSchema.safeParse({ ...minimal, message_id: -1 }).success).toBe(false);
    expect(ChatCancelSchema.safeParse({ ...minimal, junk: 1 }).success).toBe(false);
  });

  it('chat_cancelled 上行（T-137）：partial_result/session_id 可选、partial 超 TEXT_MAX 拒收、入 AGENT_UP_FRAME 联合', () => {
    const minimal = { type: 'chat_cancelled', chat_id: 3, message_id: 7 };
    expect(ChatCancelledSchema.safeParse(minimal).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse(minimal).success).toBe(true);
    expect(ChatCancelledSchema.safeParse({ ...minimal, session_id: 'sid-1' }).success).toBe(true);
    expect(ChatCancelledSchema.safeParse({ ...minimal, partial_result: '部分回复' }).success).toBe(true);
    expect(ChatCancelledSchema.safeParse({ ...minimal, session_id: '' }).success).toBe(false);
    expect(ChatCancelledSchema.safeParse({ ...minimal, partial_result: 'x'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(ChatCancelledSchema.safeParse({ ...minimal, junk: 1 }).success).toBe(false);
  });

  it('聊天帧不进入 USER_PUSH 联合（推送帧钉死 7 个，聊天更新走 REST 轮询）', () => {
    // USER_PUSH 只认 task.*/agent.*/schedule.* 帧；聊天帧 type 必须被拒
    expect(USER_PUSH.safeParse({ type: 'chat_reply', chat_id: 1, message_id: 1, session_id: 's', result: 'r' }).success).toBe(false);
    expect(USER_PUSH.safeParse({ type: 'chat_assign', chat_id: 1, message_id: 1, prompt: 'p', workdir: '/w' }).success).toBe(false);
  });
});

describe('聊天 REST DTO', () => {
  it('CreateChatSessionRequest：project_id 非负整数、多余键拒绝', () => {
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1 }).success).toBe(true);
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: -1 }).success).toBe(false);
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1, junk: 1 }).success).toBe(false);
    expect(CreateChatSessionRequestSchema.safeParse({}).success).toBe(false);
  });

  it('CreateChatSessionRequest 可选 followup_of（T-编号）：合法编号通过、非法格式拒绝、缺省仍合法', () => {
    // 接续任务聊天上下文：建会话携带源任务编号 → Hub 校验归属后落库，首轮 prompt 烘入源任务上下文
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1, followup_of: 'T-5' }).success).toBe(true);
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1, followup_of: 'T-123456789' }).success).toBe(true);
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1, followup_of: '5' }).success).toBe(false);
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1, followup_of: 'T-' }).success).toBe(false);
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1, followup_of: 't-5' }).success).toBe(false);
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1, followup_of: '' }).success).toBe(false);
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1, followup_of: 5 }).success).toBe(false);
    // 缺省（普通新建聊天）行为不变
    expect(CreateChatSessionRequestSchema.safeParse({ project_id: 1 }).success).toBe(true);
  });

  it('ChatMessagePost：content ≤CHAT_TEXT_MAX（空文本 schema 层放行——纯图消息合法，路由层组合校验）；image_ids 可选 ≤3 正整数', () => {
    expect(ChatMessagePostSchema.safeParse({ content: 'a' }).success).toBe(true);
    expect(ChatMessagePostSchema.safeParse({ content: '' }).success).toBe(true);
    expect(ChatMessagePostSchema.safeParse({ content: 'a'.repeat(CHAT_TEXT_MAX + 1) }).success).toBe(false);
    expect(ChatMessagePostSchema.safeParse({ content: 'a'.repeat(CHAT_TEXT_MAX) }).success).toBe(true);
    expect(ChatMessagePostSchema.safeParse({ content: 'a', image_ids: [1, 2, 3] }).success).toBe(true);
    expect(ChatMessagePostSchema.safeParse({ content: '', image_ids: [1] }).success).toBe(true);
    expect(ChatMessagePostSchema.safeParse({ content: 'a', image_ids: [1, 2, 3, 4] }).success).toBe(false);
    expect(ChatMessagePostSchema.safeParse({ content: 'a', image_ids: [0] }).success).toBe(false);
    expect(ChatMessagePostSchema.safeParse({ content: 'a', image_ids: [-1] }).success).toBe(false);
    expect(ChatMessagePostSchema.safeParse({ content: 'a', image_ids: 'x' }).success).toBe(false);
    expect(ChatMessagePostSchema.safeParse({ content: 'a', junk: 1 }).success).toBe(false);
  });

  it('ChatSummary：title 1..TITLE_MAX、description ≤TEXT_MAX、多余键拒绝', () => {
    expect(ChatSummarySchema.safeParse({ title: 't', description: 'd' }).success).toBe(true);
    expect(ChatSummarySchema.safeParse({ title: '', description: 'd' }).success).toBe(false);
    expect(ChatSummarySchema.safeParse({ title: 't'.repeat(TITLE_MAX + 1), description: 'd' }).success).toBe(false);
    expect(ChatSummarySchema.safeParse({ title: 't', description: 'd'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(ChatSummarySchema.safeParse({ title: 't', description: 'd', junk: 1 }).success).toBe(false);
  });

  it('ChatSession/ChatMessage/ChatSessionResponse 形状与枚举', () => {
    const session = {
      id: 1,
      project_id: 2,
      status: 'active',
      session_id: null,
      summary: null,
      task: null,
      created_at: '2026-12-21 00:00:00',
      updated_at: '2026-12-21 00:00:00',
    };
    expect(ChatSessionSchema.safeParse(session).success).toBe(true);
    expect(ChatSessionSchema.safeParse({ ...session, status: 'nope' }).success).toBe(false);
    expect(
      ChatSessionSchema.safeParse({ ...session, summary: { title: 't', description: 'd' }, session_id: 'sid' }).success,
    ).toBe(true);
    // T-β 会话三态 + 绑定任务引用（互链）：converted/closed 合法 status；task 引用形状钉死
    expect(ChatSessionSchema.safeParse({ ...session, status: 'converted' }).success).toBe(true);
    expect(ChatSessionSchema.safeParse({ ...session, status: 'closed' }).success).toBe(true);
    expect(
      ChatSessionSchema.safeParse({ ...session, status: 'converted', task: { public_id: 'T-9', status: 'done' } }).success,
    ).toBe(true);
    expect(ChatSessionSchema.safeParse({ ...session, task: { public_id: 'T-9', status: 'done', junk: 1 } }).success).toBe(false);
    expect(ChatSessionSchema.safeParse({ ...session, task: { public_id: 'T9', status: 'done' } }).success).toBe(false);
    const msg = {
      id: 5,
      role: 'user',
      kind: 'message',
      content: 'hi',
      status: 'pending',
      error: null,
      attachments: [],
      milestone: null,
      inject_state: null,
      verdict: null,
      options_json: null,
      created_at: 'x',
    };
    expect(ChatMessageSchema.safeParse(msg).success).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, role: 'bot' }).success).toBe(false);
    expect(ChatMessageSchema.safeParse({ ...msg, kind: 'memo' }).success).toBe(false);
    expect(ChatMessageSchema.safeParse({ ...msg, status: 'waiting' }).success).toBe(false);
    // attachments：图片附件元数据数组（缺省拒收——hub 恒填充；元素形状钉死）
    expect(
      ChatMessageSchema.safeParse({
        ...msg,
        attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: 123 }],
      }).success,
    ).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, attachments: [{ id: 0, filename: 'a.png', mime_type: 'image/png', size: 1 }] }).success).toBe(false);
    expect(
      ChatMessageSchema.safeParse({ ...msg, attachments: [{ id: 1, filename: 'a.png', mime_type: 'image/png', size: -1 }] }).success,
    ).toBe(false);
    expect(ChatMessageSchema.safeParse({ ...msg, attachments: [{ id: 1, filename: 'a.png', junk: 1 }] }).success).toBe(false);
    expect(
      ChatSessionResponseSchema.safeParse({ session, messages: [msg], last_id: 5 }).success,
    ).toBe(true);
    // T-137：cancel_supported 缺省容错 false（旧 hub 无字段）、显式 true 合法
    expect(
      ChatSessionResponseSchema.safeParse({ session, messages: [msg], last_id: 5, cancel_supported: true }).success,
    ).toBe(true);
    // T-137：edited_at 缺省 null（未编辑行）、显式时间戳合法；status cancelled 入枚举
    expect(ChatMessageSchema.safeParse({ ...msg, status: 'cancelled' }).success).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, edited_at: '2026-12-27 10:00:00' }).success).toBe(true);
    expect(ChatSessionResponseSchema.safeParse({ session, messages: [], last_id: null }).success).toBe(true);
  });

  it('枚举常量与契约一致（role/kind/turn/status/fail reason）', () => {
    expect([...CHAT_ROLES]).toEqual(['user', 'agent', 'system']);
    expect([...CHAT_MESSAGE_KINDS]).toEqual(['message', 'summarize_request', 'summary', 'task_progress', 'tool_activity', 'question', 'session_read']);
    // T-γ 任务进度行：kind=task_progress + milestone 枚举 + role=system 合法组合（本 it 内自建最小行）
    const row = {
      id: 5,
      role: 'system',
      kind: 'task_progress',
      content: '探索完成：已定位文件',
      status: 'replied',
      error: null,
      attachments: [],
      milestone: null,
      inject_state: null,
      verdict: null,
      options_json: null,
      created_at: 'x',
    };
    expect(ChatMessageSchema.safeParse({ ...row, milestone: 'started' }).success).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...row, milestone: 'bogus' }).success).toBe(false);
    expect(ChatMessageSchema.safeParse(row).success).toBe(true); // 无里程碑（agent 自述进展）合法
    expect([...CHAT_TURN_STATUSES]).toEqual(['pending', 'replied', 'failed', 'cancelled']);
    expect([...CHAT_SESSION_STATUSES]).toEqual(['active', 'converted', 'closed']);
    expect([...CHAT_FAIL_REASONS]).toEqual(['timeout', 'executor_error', 'workdir_not_allowed', 'busy']);
  });

  it('CreateTaskRequest 增 chat_session_id（可选非负整数；缺省仍合法）', () => {
    const base = { project_id: 1, title: 't' };
    expect(CreateTaskRequestSchema.safeParse(base).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ ...base, chat_session_id: 4 }).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ ...base, chat_session_id: 0 }).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ ...base, chat_session_id: -1 }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ ...base, chat_session_id: '4' }).success).toBe(false);
  });

  it('Assign 增 chat_id（T-γ 伴随会话寻址：可选正整数；缺省仍合法）', () => {
    const base = { type: 'assign', task_id: 'T-1', prompt: 'p', workdir: '/w' };
    expect(AssignSchema.safeParse(base).success).toBe(true);
    expect(AssignSchema.safeParse({ ...base, chat_id: 9 }).success).toBe(true);
    expect(AssignSchema.safeParse({ ...base, chat_id: 0 }).success).toBe(false);
    expect(AssignSchema.safeParse({ ...base, chat_id: -1 }).success).toBe(false);
    expect(AssignSchema.safeParse({ ...base, chat_id: '9' }).success).toBe(false);
  });
});
describe('执行中用户指令注入（T-δ：task_inject 下行 / task_inject_ack 上行 / 注入 DTO）', () => {
  it('task_inject 最小合法载荷通过独立 schema 与下行联合；多余键/非法值拒绝', () => {
    const base = { type: 'task_inject', task_id: 'T-12', message_id: 77, content: '把分页改成 20 条/页' };
    expect(TaskInjectSchema.safeParse(base).success).toBe(true);
    expect(AGENT_DOWN_FRAME.safeParse(base).success).toBe(true);
    expect(TaskInjectSchema.safeParse({ ...base, junk: 1 }).success).toBe(false);
    expect(TaskInjectSchema.safeParse({ ...base, task_id: 'T12' }).success).toBe(false);
    expect(TaskInjectSchema.safeParse({ ...base, message_id: 0 }).success).toBe(false);
    expect(TaskInjectSchema.safeParse({ ...base, content: '' }).success).toBe(false);
    expect(TaskInjectSchema.safeParse({ ...base, content: 'x'.repeat(CHAT_TEXT_MAX + 1) }).success).toBe(false);
  });

  it('task_inject_ack：state 枚举 queued/injected/dropped、reason 可选、上行联合收录', () => {
    const base = { type: 'task_inject_ack', task_id: 'T-12', message_id: 77, state: 'injected' };
    for (const state of TASK_INJECT_ACK_STATES) {
      expect(TaskInjectAckSchema.safeParse({ ...base, state }).success).toBe(true);
    }
    expect(AGENT_UP_FRAME.safeParse(base).success).toBe(true);
    expect(TaskInjectAckSchema.safeParse({ ...base, state: 'bogus' }).success).toBe(false);
    expect(TaskInjectAckSchema.safeParse({ ...base, reason: 'no active run' }).success).toBe(true);
    expect(TaskInjectAckSchema.safeParse({ ...base, junk: 1 }).success).toBe(false);
  });

  it('ChatMessage 增 inject_state/verdict（T-δ 注入生命周期与判定产物；缺省恒 null 由 hub 填充）', () => {
    const msg = {
      id: 9,
      role: 'user',
      kind: 'message',
      content: '改分页',
      status: 'pending',
      error: null,
      attachments: [],
      milestone: null,
      inject_state: null,
      verdict: null,
      options_json: null,
      created_at: 'x',
    };
    expect(ChatMessageSchema.safeParse(msg).success).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, inject_state: 'judging' }).success).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, inject_state: 'confirm' }).success).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, inject_state: 'queued' }).success).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, inject_state: 'injected' }).success).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, inject_state: 'bogus' }).success).toBe(false);
    expect(
      ChatMessageSchema.safeParse({
        ...msg,
        inject_state: 'confirm',
        verdict: { verdict: 'task_instruction', reason: '任务相关需求变更', suggestion: '建议注入' },
      }).success,
    ).toBe(true);
    expect(ChatMessageSchema.safeParse({ ...msg, verdict: { verdict: 'bogus', reason: 'r' } }).success).toBe(false);
    expect(ChatMessageSchema.safeParse({ ...msg, verdict: { verdict: 'unclear', reason: 'r', junk: 1 } }).success).toBe(false);
    expect([...CHAT_INJECT_STATES]).toEqual(['judging', 'confirm', 'queued', 'injected', 'dropped', 'ignored']);
    expect([...CHAT_INJECT_VERDICTS]).toEqual(['task_instruction', 'task_question', 'irrelevant', 'unclear']);
  });

  it('ChatMessage 增 options_json（T-116 待确认提问：question 行携选项数组 JSON，其余恒 null）', () => {
    const q = {
      id: 11,
      role: 'agent',
      kind: 'question',
      content: '深色主题用哪种蓝色基调？',
      status: 'replied',
      error: null,
      attachments: [],
      milestone: null,
      inject_state: null,
      verdict: null,
      options_json: '["深蓝","藏蓝","灰蓝"]',
      created_at: 'x',
    };
    expect(ChatMessageSchema.safeParse(q).success).toBe(true);
    // 无选项提问（等待输入答复形态）：options_json null 合法
    expect(ChatMessageSchema.safeParse({ ...q, options_json: null }).success).toBe(true);
    // 缺省拒收（strict 契约：hub 恒填充该键，与 attachments 同哲学）
    const { options_json: _drop, ...rest } = q;
    expect(ChatMessageSchema.safeParse(rest).success).toBe(false);
  });

  it('ChatInjectConfirmRequest：action 枚举 inject/ignore、多余键拒绝', () => {
    expect(ChatInjectConfirmRequestSchema.safeParse({ action: 'inject' }).success).toBe(true);
    expect(ChatInjectConfirmRequestSchema.safeParse({ action: 'ignore' }).success).toBe(true);
    expect(ChatInjectConfirmRequestSchema.safeParse({ action: 'bogus' }).success).toBe(false);
    expect(ChatInjectConfirmRequestSchema.safeParse({ action: 'inject', junk: 1 }).success).toBe(false);
  });
});
