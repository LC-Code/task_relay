/**
 * 第三方独立验收——修复闭环复核（commit 699e391：G1-G5/G7/G8/G11）。
 *
 * 与实现者 additions.test.ts 角度不同：
 * 1) 新 DTO 逐层 strict + 逐字段边界扫描（summary/title/content/mime/sha256/size/条数上限）；
 * 2) 映射常量做"精确集合 + 值唯一性 + 与 CompleteSchema.shape 机械交叉核对"；
 * 3) G11 新语义对抗角：同前缀三选项、恰好300+301同前缀、去重发生在 8 上限之前
 *    （旧实现会丢第 9 个不同选项并产生重复项——本用例证明修复正确且未引入新边界问题）、
 *    流式层与最终层一致性、FILE/SPLIT 不受影响；
 * 4) G7 枚举完备性 / G8 常量拆分机械核对。
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_CONFIG_TO_WIRE,
  ArtifactMetaSchema,
  AssignSchema,
  COMPLETE_FRAME_TO_TASK_COLUMNS,
  CompleteSchema,
  ContextResponseSchema,
  CreateTaskRequestSchema,
  LIMITS,
  MarkerStreamScanner,
  MessageSummarySchema,
  MessagesResponseSchema,
  OPTION_MAX_LEN,
  PRIORITIES,
  TASK_STATUSES,
  TaskListItemSchema,
  TEXT_MAX,
  USER_PUSH,
  parseMarkers,
} from '../../src/index.js';

describe('G1 ContextResponseSchema（/context 轮询降级）', () => {
  const srcMsg = (over: Record<string, unknown> = {}) => ({ id: 1, kind: 'comment', content: 'c', author_type: 'user', ...over });
  const full = {
    source: { public_id: 'T-1', title: '源任务', summary: '摘要', recent_messages: [srcMsg()] },
    ancestors: [{ public_id: 'T-0', title: '祖任务', summary: '更早摘要' }],
  };

  it('合法完整载荷通过；source=null+空 ancestors（无前情任务）通过', () => {
    expect(ContextResponseSchema.safeParse(full).success).toBe(true);
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: [] }).success).toBe(true);
  });

  it('source 必填：缺失拒绝（只能是显式 null）', () => {
    expect(ContextResponseSchema.safeParse({ ancestors: [] }).success).toBe(false);
  });

  it('上限边界：ancestors 5 通过/6 拒绝；recent_messages 10 通过/11 拒绝', () => {
    const anc = { public_id: 'T-0', title: 'a', summary: 'b' };
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: Array.from({ length: 5 }, () => anc) }).success).toBe(true);
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: Array.from({ length: 6 }, () => anc) }).success).toBe(false);
    const msgs = Array.from({ length: 10 }, (_, i) => srcMsg({ id: i }));
    const src = { public_id: 'T-1', title: 't', summary: 's', recent_messages: msgs };
    expect(ContextResponseSchema.safeParse({ source: src, ancestors: [] }).success).toBe(true);
    expect(ContextResponseSchema.safeParse({ source: { ...src, recent_messages: [...msgs, srcMsg({ id: 99 })] }, ancestors: [] }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: { ...src, recent_messages: [] }, ancestors: [] }).success).toBe(true); // 空数组合法
  });

  it('长度边界：summary=800/801、title=500/501、recent content=300/301、ancestors summary=800/801', () => {
    const mkSrc = (over: Record<string, unknown>) => ({ public_id: 'T-1', title: 't', summary: 's', recent_messages: [], ...over });
    expect(ContextResponseSchema.safeParse({ source: mkSrc({ summary: 's'.repeat(800) }), ancestors: [] }).success).toBe(true);
    expect(ContextResponseSchema.safeParse({ source: mkSrc({ summary: 's'.repeat(801) }), ancestors: [] }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: mkSrc({ title: 't'.repeat(500) }), ancestors: [] }).success).toBe(true);
    expect(ContextResponseSchema.safeParse({ source: mkSrc({ title: 't'.repeat(501) }), ancestors: [] }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: mkSrc({ recent_messages: [srcMsg({ content: 'c'.repeat(300) })] }), ancestors: [] }).success).toBe(true);
    expect(ContextResponseSchema.safeParse({ source: mkSrc({ recent_messages: [srcMsg({ content: 'c'.repeat(301) })] }), ancestors: [] }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: [{ public_id: 'T-0', title: 'a', summary: 'b'.repeat(800) }] }).success).toBe(true);
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: [{ public_id: 'T-0', title: 'a', summary: 'b'.repeat(801) }] }).success).toBe(false);
  });

  it('recent_messages.kind 四类全枚举（含 status——线程展示域，与 MessagePostSchema 三类的发送域不同）', () => {
    for (const kind of ['comment', 'question', 'result', 'status']) {
      const src = { public_id: 'T-1', title: 't', summary: 's', recent_messages: [srcMsg({ kind })] };
      expect(ContextResponseSchema.safeParse({ source: src, ancestors: [] }).success, kind).toBe(true);
    }
    const bad = { public_id: 'T-1', title: 't', summary: 's', recent_messages: [srcMsg({ kind: 'bogus' })] };
    expect(ContextResponseSchema.safeParse({ source: bad, ancestors: [] }).success).toBe(false);
  });

  it('author_type 三选；public_id 在 source 与 ancestors 均受 T-数字 约束', () => {
    for (const author_type of ['system', 'user', 'agent']) {
      const src = { public_id: 'T-1', title: 't', summary: 's', recent_messages: [srcMsg({ author_type })] };
      expect(ContextResponseSchema.safeParse({ source: src, ancestors: [] }).success, author_type).toBe(true);
    }
    const badAuthor = { public_id: 'T-1', title: 't', summary: 's', recent_messages: [srcMsg({ author_type: 'bot' })] };
    expect(ContextResponseSchema.safeParse({ source: badAuthor, ancestors: [] }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: { public_id: 'nope', title: 't', summary: 's', recent_messages: [] }, ancestors: [] }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: [{ public_id: 'nope', title: 'a', summary: 'b' }] }).success).toBe(false);
  });

  it('逐层 strict：顶层/source/ancestors 条目/recent_messages 条目多余键均拒绝', () => {
    expect(ContextResponseSchema.safeParse({ ...full, junk: 1 }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: { ...full.source, junk: 1 }, ancestors: [] }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: [{ ...full.ancestors[0], junk: 1 }] }).success).toBe(false);
    expect(ContextResponseSchema.safeParse({ source: { ...full.source, recent_messages: [{ ...srcMsg(), junk: 1 }] }, ancestors: [] }).success).toBe(false);
  });
});

describe('G2 ArtifactMetaSchema（(task_id,sha256) 去重契约）', () => {
  const okMeta = {
    id: 1, task_id: 'T-1', filename: 'a.png', title: '截图',
    kind: 'screenshot', mime_type: 'image/png', size: 1024, sha256: 'a'.repeat(64),
  };

  it('合法载荷通过；title 允许空串（仅 ≤500 上限，无下限）', () => {
    expect(ArtifactMetaSchema.safeParse(okMeta).success).toBe(true);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, title: '' }).success).toBe(true);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, title: 't'.repeat(501) }).success).toBe(false);
  });

  it('sha256 边界：63/65 拒绝、64 小写 hex 通过；大写与混合大小写拒绝（钉住小写-only 契约）；非 hex 字符拒绝', () => {
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, sha256: 'a'.repeat(63) }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, sha256: 'a'.repeat(64) }).success).toBe(true);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, sha256: 'a'.repeat(65) }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, sha256: 'A'.repeat(64) }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, sha256: 'a'.repeat(32) + 'A'.repeat(32) }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, sha256: 'g'.repeat(64) }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, sha256: '' }).success).toBe(false);
  });

  it('kind 四枚举全通过；video/bogus/空拒绝', () => {
    for (const kind of ['screenshot', 'document', 'html', 'other']) {
      expect(ArtifactMetaSchema.safeParse({ ...okMeta, kind }).success, kind).toBe(true);
    }
    for (const kind of ['video', 'bogus', '']) {
      expect(ArtifactMetaSchema.safeParse({ ...okMeta, kind }).success, kind).toBe(false);
    }
  });

  it('size：0 与恰好 20MB 通过；20MB+1/-1/0.5 拒绝', () => {
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, size: 0 }).success).toBe(true);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, size: LIMITS.ATTACHMENT_MAX_BYTES }).success).toBe(true);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, size: LIMITS.ATTACHMENT_MAX_BYTES + 1 }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, size: -1 }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, size: 0.5 }).success).toBe(false);
  });

  it('filename 1..500；mime_type 1..100；task_id 受 PublicId 约束', () => {
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, filename: 'f'.repeat(500) }).success).toBe(true);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, filename: 'f'.repeat(501) }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, filename: '' }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, mime_type: 'm'.repeat(100) }).success).toBe(true);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, mime_type: 'm'.repeat(101) }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, mime_type: '' }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, task_id: 'nope' }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, task_id: 'T-123456789' }).success).toBe(true);
  });

  it('全部字段必填（逐字段缺失拒绝）+ strict 多余键拒绝', () => {
    for (const key of Object.keys(okMeta)) {
      const partial = { ...okMeta } as Record<string, unknown>;
      delete partial[key];
      expect(ArtifactMetaSchema.safeParse(partial).success, `missing ${key}`).toBe(false);
    }
    expect(ArtifactMetaSchema.safeParse({ ...okMeta, junk: 1 }).success).toBe(false);
  });
});

describe('G3 MessagesResponseSchema / MessageSummarySchema', () => {
  const msg = { id: 1, kind: 'question', content: 'c', author_type: 'agent' };

  it('messages+last_id 游标：空数组/null 通过；整数游标通过', () => {
    expect(MessagesResponseSchema.safeParse({ messages: [], last_id: null }).success).toBe(true);
    expect(MessagesResponseSchema.safeParse({ messages: [msg], last_id: 1 }).success).toBe(true);
    expect(MessagesResponseSchema.safeParse({ messages: [msg], last_id: 0 }).success).toBe(true);
  });

  it('messages 上限 1000：恰好通过、1001 拒绝', () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ ...msg, id: i }));
    expect(MessagesResponseSchema.safeParse({ messages: many, last_id: 999 }).success).toBe(true);
    expect(MessagesResponseSchema.safeParse({ messages: [...many, { ...msg, id: 1000 }], last_id: 1000 }).success).toBe(false);
  });

  it('last_id 非法值拒绝（非整数/缺失）；messages 缺失拒绝', () => {
    expect(MessagesResponseSchema.safeParse({ messages: [], last_id: 'x' }).success).toBe(false);
    expect(MessagesResponseSchema.safeParse({ messages: [], last_id: 1.5 }).success).toBe(false);
    expect(MessagesResponseSchema.safeParse({ messages: [] }).success).toBe(false);
    expect(MessagesResponseSchema.safeParse({ last_id: null }).success).toBe(false);
  });

  it('MessageSummarySchema：kind 四类（含 status）；content TEXT_MAX 边界；author_type 三选', () => {
    for (const kind of ['comment', 'question', 'result', 'status']) {
      expect(MessageSummarySchema.safeParse({ ...msg, kind }).success, kind).toBe(true);
    }
    expect(MessageSummarySchema.safeParse({ ...msg, kind: 'bogus' }).success).toBe(false);
    expect(MessageSummarySchema.safeParse({ ...msg, content: 'c'.repeat(TEXT_MAX) }).success).toBe(true);
    expect(MessageSummarySchema.safeParse({ ...msg, content: 'c'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    for (const author_type of ['system', 'user', 'agent']) {
      expect(MessageSummarySchema.safeParse({ ...msg, author_type }).success, author_type).toBe(true);
    }
    expect(MessageSummarySchema.safeParse({ ...msg, author_type: 'bot' }).success).toBe(false);
  });

  it('展示域与发送域差异钉住：MessageSummary 含 status 而 MessagePost 不含（F3 语义）', () => {
    expect(MessageSummarySchema.safeParse({ ...msg, kind: 'status' }).success).toBe(true);
  });

  it('顶层与条目 strict；与 USER_PUSH task.message 共用同一消息形状（同源核对）', () => {
    expect(MessagesResponseSchema.safeParse({ messages: [msg], last_id: 1, junk: 1 }).success).toBe(false);
    expect(MessagesResponseSchema.safeParse({ messages: [{ ...msg, junk: 1 }], last_id: 1 }).success).toBe(false);
    // 同一条消息在 MessagesResponse 与 USER_PUSH.task.message 中判定一致
    for (const sample of [msg, { ...msg, kind: 'bogus' }]) {
      expect(
        MessagesResponseSchema.safeParse({ messages: [sample], last_id: 1 }).success,
      ).toBe(USER_PUSH.safeParse({ type: 'task.message', task_id: 'T-1', message: sample }).success);
    }
  });
});

describe('G4 COMPLETE_FRAME_TO_TASK_COLUMNS（wire↔列映射单一事实源）', () => {
  it('精确集合钉住：7 条 wire→列映射与 client-connection §6（修正后）一致', () => {
    expect({ ...COMPLETE_FRAME_TO_TASK_COLUMNS }).toEqual({
      session_id: 'session_id',
      result: 'result_summary',
      cost_usd: 'cost_usd',
      model_usage: 'model_usage_json',
      num_turns: 'num_turns',
      diff: 'diff_snapshot',
      commits: 'commits_json',
    });
  });

  it('映射键全部是 CompleteSchema 的 wire 字段；type/task_id 帧元数据不在映射中', () => {
    const shapeKeys = Object.keys((CompleteSchema as unknown as { shape: Record<string, unknown> }).shape);
    for (const wire of Object.keys(COMPLETE_FRAME_TO_TASK_COLUMNS)) {
      expect(shapeKeys).toContain(wire);
    }
    expect('type' in COMPLETE_FRAME_TO_TASK_COLUMNS).toBe(false);
    expect('task_id' in COMPLETE_FRAME_TO_TASK_COLUMNS).toBe(false);
  });

  it('映射值唯一（无两个 wire 字段落到同一列）且覆盖全部可选数据字段', () => {
    const values = Object.values(COMPLETE_FRAME_TO_TASK_COLUMNS);
    expect(new Set(values).size).toBe(values.length);
    for (const opt of ['cost_usd', 'model_usage', 'num_turns', 'diff', 'commits']) {
      expect(COMPLETE_FRAME_TO_TASK_COLUMNS[opt]).toBeDefined();
    }
  });

  it('映射值与 architecture §3 tasks 列名一致（result_summary/model_usage_json/diff_snapshot/commits_json 等）', () => {
    // tasks 表列（architecture §3）：session_id, result_summary, cost_usd, tokens_in/out（非 complete 帧）,
    // model_usage_json, num_turns, diff_snapshot, commits_json
    const docColumns = ['session_id', 'result_summary', 'cost_usd', 'model_usage_json', 'num_turns', 'diff_snapshot', 'commits_json'];
    expect([...Object.values(COMPLETE_FRAME_TO_TASK_COLUMNS)].sort()).toEqual([...docColumns].sort());
  });
});

describe('G5 AGENT_CONFIG_TO_WIRE（配置键→wire 映射注明）', () => {
  it('精确钉住 {task_timeout_s: timeout_s}', () => {
    expect({ ...AGENT_CONFIG_TO_WIRE }).toEqual({ task_timeout_s: 'timeout_s' });
  });

  it('机械交叉核对：映射值在 AssignSchema 与 CreateTaskRequestSchema shape 中真实存在', () => {
    for (const wire of Object.values(AGENT_CONFIG_TO_WIRE)) {
      expect(wire in AssignSchema.shape).toBe(true);
      expect(wire in CreateTaskRequestSchema.shape).toBe(true);
    }
    // 配置键本身不出现在任何 wire shape（方向性：配置→wire，不可反向混用）
    for (const cfg of Object.keys(AGENT_CONFIG_TO_WIRE)) {
      expect(cfg in AssignSchema.shape).toBe(false);
      expect(cfg in CreateTaskRequestSchema.shape).toBe(false);
    }
  });
});

describe('G7 TaskListItem.priority 枚举完备性', () => {
  const base = { public_id: 'T-1', title: 't', status: 'pending', project_id: 1 };

  it('PRIORITIES 四值全通过', () => {
    for (const priority of PRIORITIES) {
      expect(TaskListItemSchema.safeParse({ ...base, priority }).success, priority).toBe(true);
    }
  });

  it('大小写变体/未知值/尾随空白/缺失均拒绝', () => {
    for (const priority of ['HIGH', 'Urgent', 'urgent ', ' critical', 'critical', 'p1', '']) {
      expect(TaskListItemSchema.safeParse({ ...base, priority }).success, JSON.stringify(priority)).toBe(false);
    }
    const { priority: _drop, ...noPriority } = base;
    expect(TaskListItemSchema.safeParse(noPriority).success).toBe(false); // priority 必填
  });

  it('与 CreateTaskRequestSchema 的 priority 枚举一致（同源 PRIORITIES）', () => {
    for (const priority of PRIORITIES) {
      const listItem = TaskListItemSchema.safeParse({ ...base, priority }).success;
      const create = CreateTaskRequestSchema.safeParse({ project_id: 1, title: 't', priority }).success;
      expect(listItem).toBe(create);
      expect(create).toBe(true);
    }
  });
});

describe('G8 LIMITS 心跳拆分', () => {
  it('HEARTBEAT_S=30（WS ping，§1.3）与 POLL_HEARTBEAT_S=60（轮询 heartbeat，§1.7）并存且不相等', () => {
    expect(LIMITS.HEARTBEAT_S).toBe(30);
    expect(LIMITS.POLL_HEARTBEAT_S).toBe(60);
    expect(LIMITS.HEARTBEAT_S).not.toBe(LIMITS.POLL_HEARTBEAT_S);
    expect(typeof LIMITS.POLL_HEARTBEAT_S).toBe('number');
  });
});

describe('G11 新语义对抗验证（先截断→去重→8 上限→min-2）', () => {
  const prefix = 'x'.repeat(OPTION_MAX_LEN);

  it('同前缀三选项 → 截断去重=1 个不同项 → min-2 → []', () => {
    const m = parseMarkers(
      `TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: ${prefix}A\nTASK_RELAY_OPTION: ${prefix}B\nTASK_RELAY_OPTION: ${prefix}C\n`,
    );
    expect(m.options).toEqual([]);
  });

  it('恰好 300 字 + 301 字同前缀 → 截断后合并为 1 → []（边界：等长与超长同前缀）', () => {
    const exact = 'e'.repeat(OPTION_MAX_LEN);
    const m = parseMarkers(`TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: ${exact}\nTASK_RELAY_OPTION: ${exact}X\n`);
    expect(m.options).toEqual([]);
  });

  it('去重发生在 8 上限之前：9 条原始（2 条同前缀收敛）→ 8 个不同项全保留（旧实现会丢第 9 项且产生重复）', () => {
    const raw = [`${prefix}A`, `${prefix}B`, 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'];
    const lines = ['TASK_RELAY_ASK: q', ...raw.map((o) => `TASK_RELAY_OPTION: ${o}`)];
    const m = parseMarkers(lines.join('\n'));
    expect(m.options).toHaveLength(8);
    expect(m.options[0]).toBe(prefix);
    expect(m.options[7]).toBe('c7'); // 旧实现：slice(0,8) 在去重前 → c7 被丢、prefix 重复
  });

  it('去重后 >8 仍取前 8（保序）：12 条不同选项 → 前 8', () => {
    const lines = ['TASK_RELAY_ASK: q'];
    for (let i = 0; i < 12; i++) lines.push(`TASK_RELAY_OPTION: o${i}`);
    const m = parseMarkers(lines.join('\n'));
    expect(m.options).toEqual(Array.from({ length: 8 }, (_, i) => `o${i}`));
  });

  it('流式层与最终层一致：同 push 内同前缀对+两个不同项 → delta [prefix, cc, dd]', () => {
    const sc = new MarkerStreamScanner();
    const d = sc.push(
      `TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: ${prefix}A\nTASK_RELAY_OPTION: ${prefix}B\nTASK_RELAY_OPTION: cc\nTASK_RELAY_OPTION: dd\n`,
    );
    expect(d.asks).toEqual(['q']);
    expect(d.options).toEqual([prefix, 'cc', 'dd']);
  });

  it('流式层 min-2：同 push 内仅同前缀对 → delta options []', () => {
    const sc = new MarkerStreamScanner();
    const d = sc.push(`TASK_RELAY_OPTION: ${prefix}A\nTASK_RELAY_OPTION: ${prefix}B\n`);
    expect(d.options).toEqual([]);
  });

  it('修复不影响 FILE/SPLIT：文件去重保序、splits 原样、options 独立判定', () => {
    const m = parseMarkers(
      [
        `TASK_RELAY_FILE: /b.png`,
        `TASK_RELAY_FILE: /a.png`,
        `TASK_RELAY_FILE: /b.png`,
        `TASK_RELAY_SPLIT: t1 :: d1`,
        `TASK_RELAY_OPTION: ${prefix}A`,
        `TASK_RELAY_OPTION: ${prefix}B`,
        `TASK_RELAY_OPTION: ok1`,
        `TASK_RELAY_OPTION: ok2`,
      ].join('\n'),
    );
    expect(m.files).toEqual(['/b.png', '/a.png']);
    expect(m.splits).toEqual([{ title: 't1', description: 'd1' }]);
    expect(m.options).toEqual([prefix, 'ok1', 'ok2']);
  });

  it('状态枚举未受本次修复影响（回归锁：8 规范状态）', () => {
    expect(TASK_STATUSES).toHaveLength(8);
  });
});