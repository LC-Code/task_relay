import { describe, expect, it } from 'vitest';
import {
  CreateTaskRequestSchema,
  LoginRequestSchema,
  LoginResponseSchema,
  MessageReplySchema,
  PasswordPolicy,
  RegisterRequestSchema,
  ScheduleRequestSchema,
  TEXT_MAX,
  TITLE_MAX,
  WechatBindSchema,
  WsTicketResponseSchema,
} from '../src/index.js';

describe('认证 DTO', () => {
  it('注册：邮箱格式 + 密码最小 10 + 名称长度', () => {
    expect(RegisterRequestSchema.safeParse({ email: 'a@b.co', password: 'longenough1', name: '张三' }).success).toBe(true);
    expect(RegisterRequestSchema.safeParse({ email: 'not-an-email', password: 'longenough1', name: 'x' }).success).toBe(false);
    expect(RegisterRequestSchema.safeParse({ email: 'a@b.co', password: 'short1', name: 'x' }).success).toBe(false);
    expect(PasswordPolicy.MIN).toBe(10);
  });

  it('登录响应结构', () => {
    const jwtStub = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.c2lnbmF0dXJlLXN0dWI';
    expect(LoginResponseSchema.safeParse({ token: jwtStub, user: { id: 1, email: 'a@b.co', name: 'x', role: 'user' } }).success).toBe(true);
    expect(LoginResponseSchema.safeParse({ token: jwtStub, user: { id: 1, email: 'a@b.co', name: 'x', role: 'root' } }).success).toBe(false);
    expect(LoginRequestSchema.safeParse({ email: 'a@b.co', password: 'p' }).success).toBe(true);
  });

  it('ticket 响应与 bind 契约', () => {
    expect(WsTicketResponseSchema.safeParse({ ticket: 'wst_0123456789abcdef', expires_in: 30 }).success).toBe(true);
    expect(WechatBindSchema.safeParse({ bind_ticket: 'bt_0123456789' }).success).toBe(true);
    expect(WechatBindSchema.safeParse({ bind_ticket: 'bt_x', openid: 'oevil' }).success).toBe(false); // openid 永不客户端传入
  });
});

describe('任务 DTO', () => {
  const base = { project_id: 5, title: '修个 bug' };

  it('创建任务合法载荷 + 可选参数', () => {
    expect(CreateTaskRequestSchema.safeParse(base).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ ...base, priority: 'urgent', timeout_s: 600, max_budget_usd: 2.5, auto_commit_push: false }).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ ...base, followup_of: 'T-1192', parent_source: 'T-1180' }).success).toBe(true);
  });

  it('创建任务不含 permission_mode（v2.2 定案）', () => {
    expect(CreateTaskRequestSchema.safeParse({ ...base, permission_mode: 'bypass' }).success).toBe(false);
  });

  it('长度上限：title ≤ TITLE_MAX、description ≤ TEXT_MAX', () => {
    expect(CreateTaskRequestSchema.safeParse({ ...base, title: 'x'.repeat(TITLE_MAX + 1) }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ ...base, description: 'x'.repeat(TEXT_MAX + 1) }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ ...base, title: '' }).success).toBe(false);
  });

  it('priority 枚举与数值边界', () => {
    expect(CreateTaskRequestSchema.safeParse({ ...base, priority: 'nope' }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ ...base, timeout_s: 0 }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ ...base, max_budget_usd: -1 }).success).toBe(false);
  });

  it('followup_of 格式校验', () => {
    expect(CreateTaskRequestSchema.safeParse({ ...base, followup_of: 'nope' }).success).toBe(false);
  });

  it('image_ids：正整数数组 ≤20；非法形状拒绝', () => {
    expect(CreateTaskRequestSchema.safeParse({ ...base, image_ids: [1, 2, 3] }).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ ...base, image_ids: [] }).success).toBe(true);
    expect(CreateTaskRequestSchema.safeParse({ ...base, image_ids: Array.from({ length: 21 }, (_, i) => i) }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ ...base, image_ids: [-1] }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ ...base, image_ids: ['1'] }).success).toBe(false);
    expect(CreateTaskRequestSchema.safeParse({ ...base, image_ids: '1' }).success).toBe(false);
  });

  it('答复消息：option 可选且 ≤300', () => {
    expect(MessageReplySchema.safeParse({ content: '答复' }).success).toBe(true);
    expect(MessageReplySchema.safeParse({ content: '答复', option: '方案 A' }).success).toBe(true);
    expect(MessageReplySchema.safeParse({ content: '答复', option: 'x'.repeat(301) }).success).toBe(false);
    expect(MessageReplySchema.safeParse({ content: '' }).success).toBe(false);
  });
});

describe('调度 DTO', () => {
  it('调度请求：cron/timezone/prompt_template 必填，agent_id 可选', () => {
    const ok = { name: '日报', cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt_template: '生成日报', project_id: 5 };
    expect(ScheduleRequestSchema.safeParse(ok).success).toBe(true);
    expect(ScheduleRequestSchema.safeParse({ ...ok, agent_id: 7 }).success).toBe(true);
    expect(ScheduleRequestSchema.safeParse({ ...ok, cron: '' }).success).toBe(false);
    expect(ScheduleRequestSchema.safeParse({ ...ok, timezone: '' }).success).toBe(false);
    expect(ScheduleRequestSchema.safeParse({ ...ok, evil: 1 }).success).toBe(false);
  });
});