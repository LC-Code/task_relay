import { describe, expect, it } from 'vitest';
import {
  AGENT_CONFIG_TO_WIRE,
  AGENT_DOWN_FRAME,
  QuestionSchema,
  AGENT_UP_FRAME,
  ArtifactMetaSchema,
  COMPLETE_FRAME_TO_TASK_COLUMNS,
  CompleteSchema,
  ContextResponseSchema,
  LIMITS,
  MessageSummarySchema,
  MessagesResponseSchema,
  OPTION_MAX_LEN,
  TaskListItemSchema,
  parseMarkers,
} from '../src/index.js';

/** 验收缺口 G1-G5/G7/G8 的增补测试（第三方验收报告 phase0-verifier） */

describe('G1 /context 响应 DTO', () => {
  it('有前情：source + ancestors', () => {
    const ok = ContextResponseSchema.parse({
      source: {
        public_id: 'T-1192',
        title: '源任务',
        summary: 's'.repeat(800),
        recent_messages: [{ id: 1, kind: 'result', content: 'c', author_type: 'agent' }],
      },
      ancestors: [{ public_id: 'T-1188', title: '祖任务', summary: 'x' }],
    });
    expect(ok.source?.public_id).toBe('T-1192');
    expect(ok.source?.summary).toHaveLength(800);
  });

  it('无前情：source=null + 空 ancestors', () => {
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: [] }).success).toBe(true);
  });

  it('上限：summary>800 / recent_messages>10 / ancestors>5 拒绝', () => {
    const base = { public_id: 'T-1', title: 't', summary: 's' };
    expect(ContextResponseSchema.safeParse({ source: null, ancestors: Array.from({ length: 6 }, () => base) }).success).toBe(false);
    const src = {
      public_id: 'T-1',
      title: 't',
      summary: 's'.repeat(801),
      recent_messages: [],
    };
    expect(ContextResponseSchema.safeParse({ source: src, ancestors: [] }).success).toBe(false);
    const msgs = Array.from({ length: 11 }, (_, i) => ({ id: i, kind: 'comment' as const, content: 'c', author_type: 'user' as const }));
    expect(ContextResponseSchema.safeParse({ source: { ...src, summary: 's', recent_messages: msgs }, ancestors: [] }).success).toBe(false);
  });
});

describe('G2 产物元数据 DTO', () => {
  const ok = {
    id: 1,
    task_id: 'T-1',
    filename: 'a.png',
    title: '截图',
    kind: 'screenshot',
    mime_type: 'image/png',
    size: 1024,
    sha256: 'a'.repeat(64),
  };

  it('合法载荷通过；sha256 必须 64 位小写 hex', () => {
    expect(ArtifactMetaSchema.safeParse(ok).success).toBe(true);
    expect(ArtifactMetaSchema.safeParse({ ...ok, sha256: 'A'.repeat(64) }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...ok, sha256: 'abc' }).success).toBe(false);
  });

  it('kind 枚举；size 超附件上限拒绝', () => {
    expect(ArtifactMetaSchema.safeParse({ ...ok, kind: 'bogus' }).success).toBe(false);
    expect(ArtifactMetaSchema.safeParse({ ...ok, size: LIMITS.ATTACHMENT_MAX_BYTES + 1 }).success).toBe(false);
  });
});

describe('G3 线程消息响应 DTO', () => {
  it('messages + last_id 游标', () => {
    expect(MessagesResponseSchema.safeParse({ messages: [], last_id: null }).success).toBe(true);
    expect(MessagesResponseSchema.safeParse({ messages: [{ id: 1, kind: 'comment', content: 'c', author_type: 'user' }], last_id: 1 }).success).toBe(true);
    expect(MessagesResponseSchema.safeParse({ messages: [{ id: 1, kind: 'bogus', content: 'c', author_type: 'user' }] }).success).toBe(false);
    expect(MessageSummarySchema.safeParse({ id: 1, kind: 'status', content: 'c', author_type: 'system' }).success).toBe(true);
  });
});

describe('G4 wire↔列映射', () => {
  it('映射键全部存在于 CompleteSchema wire 字段；值非空', () => {
    const wireKeys = Object.keys(
      (CompleteSchema as unknown as { shape: Record<string, unknown> }).shape,
    ).filter((k) => k !== 'type');
    for (const [wire, column] of Object.entries(COMPLETE_FRAME_TO_TASK_COLUMNS)) {
      expect(wireKeys).toContain(wire);
      expect(column.length).toBeGreaterThan(0);
    }
    // 必填 wire 字段必须在映射中
    for (const req of ['session_id', 'result']) {
      expect(COMPLETE_FRAME_TO_TASK_COLUMNS[req]).toBeDefined();
    }
  });
});

describe('G5 配置键映射 / G7 优先级枚举 / G8 心跳拆分', () => {
  it('task_timeout_s 映射到 timeout_s', () => {
    expect(AGENT_CONFIG_TO_WIRE.task_timeout_s).toBe('timeout_s');
  });

  it('TaskListItem.priority 使用枚举（拒绝任意字符串）', () => {
    const base = { public_id: 'T-1', title: 't', status: 'pending', project_id: 1 };
    expect(TaskListItemSchema.safeParse({ ...base, priority: 'high' }).success).toBe(true);
    expect(TaskListItemSchema.safeParse({ ...base, priority: 'whatever' }).success).toBe(false);
  });

  it('WS ping 30s 与轮询 heartbeat 60s 拆分', () => {
    expect(LIMITS.HEARTBEAT_S).toBe(30);
    expect(LIMITS.POLL_HEARTBEAT_S).toBe(60);
  });
});

describe('G11 修复回归：截断先去重后', () => {
  it('前 300 字相同的两选项去重合并（旧行为会产生重复按钮）', () => {
    const prefix = 'x'.repeat(OPTION_MAX_LEN);
    const m = parseMarkers(
      `TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: ${prefix}A\nTASK_RELAY_OPTION: ${prefix}B\nTASK_RELAY_OPTION: cc\nTASK_RELAY_OPTION: dd\n`,
    );
    // 旧实现：[prefix, prefix, cc, dd]（重复按钮）；修复后：截断→去重→[prefix, cc, dd]
    expect(m.options).toEqual([prefix, 'cc', 'dd']);
  });

  it('去重后不足 2 个不同选项 → 按 min-2 规则视为无选项（选项 UI 需至少两个选择）', () => {
    const prefix = 'x'.repeat(OPTION_MAX_LEN);
    const m = parseMarkers(`TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: ${prefix}A\nTASK_RELAY_OPTION: ${prefix}B\n`);
    expect(m.options).toEqual([]);
  });

  it('300 字内不同的选项不去重', () => {
    const m = parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: aa\nTASK_RELAY_OPTION: bb\n');
    expect(m.options).toEqual(['aa', 'bb']);
  });
});
describe('QuestionSchema（ASK 帧，PRD F4）', () => {
  it('合法载荷通过；options 2-8 条；content 上限', () => {
    expect(QuestionSchema.safeParse({ type: 'question', task_id: 'T-1', content: '选哪个', options: ['A', 'B'] }).success).toBe(true);
    expect(QuestionSchema.safeParse({ type: 'question', task_id: 'T-1', content: 'q' }).success).toBe(true);
    expect(QuestionSchema.safeParse({ type: 'question', task_id: 'T-1', content: 'q', options: ['only'] }).success).toBe(false);
    expect(QuestionSchema.safeParse({ type: 'question', task_id: 'T-1', content: '' }).success).toBe(false);
    expect(QuestionSchema.safeParse({ type: 'question', task_id: 'T-1', content: 'q', evil: 1 }).success).toBe(false);
  });

  it('判别联合识别 question 帧', () => {
    expect(AGENT_UP_FRAME.safeParse({ type: 'question', task_id: 'T-1', content: 'q' }).success).toBe(true);
  });
});

describe('T-113 缓存清除帧（cache_clear 下行 / cache_cleared 上行）', () => {
  it('AGENT_DOWN_FRAME 收 cache_clear（无载荷）；多余键拒绝（strict）', () => {
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'cache_clear' }).success).toBe(true);
    expect(AGENT_DOWN_FRAME.safeParse({ type: 'cache_clear', junk: 1 }).success).toBe(false);
  });

  it('AGENT_UP_FRAME 收 cache_cleared{ok}；freed_bytes 负数拒绝', () => {
    expect(AGENT_UP_FRAME.safeParse({ type: 'cache_cleared', ok: true, freed_bytes: 1024 }).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse({ type: 'cache_cleared', ok: false, error: 'disk' }).success).toBe(true);
    expect(AGENT_UP_FRAME.safeParse({ type: 'cache_cleared', ok: true, freed_bytes: -1 }).success).toBe(false);
  });
});
