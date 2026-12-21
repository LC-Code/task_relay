import { z } from 'zod';
import { NOTIFICATION_TYPES, PRIORITIES, PUBLIC_ID_RE, ROLES, TASK_STATUSES, TEXT_MAX, TITLE_MAX } from './constants.js';

/**
 * REST DTO（architecture §4.1）。全部 .strict()；
 * IDOR 总规则：引用型实体 ID 的归属校验在 Hub 路由层执行（schema 只校验形状）。
 */

const EmailShape = z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'invalid email shape');
const PublicId = z.string().regex(PUBLIC_ID_RE);

export const RegisterRequestSchema = z
  .object({
    email: EmailShape,
    password: z.string().min(10).max(128),
    name: z.string().min(1).max(100),
  })
  .strict();

export const LoginRequestSchema = z.object({ email: EmailShape, password: z.string().min(1).max(128) }).strict();

export const LoginResponseSchema = z
  .object({
    token: z.string().min(20).max(2048),
    user: z
      .object({ id: z.number().int(), email: EmailShape, name: z.string().max(100), role: z.enum(ROLES) })
      .strict(),
  })
  .strict();

export const WsTicketResponseSchema = z
  .object({ ticket: z.string().min(20).max(200), expires_in: z.number().int().positive() })
  .strict();

/** v2.2 定案：bind 仅 JWT 途径；openid 永不客户端传入 */
export const WechatBindSchema = z.object({ bind_ticket: z.string().min(10).max(200) }).strict();

/** v2.2 定案：创建任务不含 permission_mode（Agent 本地配置 only，tasks 列为审计快照） */
export const CreateTaskRequestSchema = z
  .object({
    project_id: z.number().int().min(0),
    title: z.string().min(1).max(TITLE_MAX),
    description: z.string().max(TEXT_MAX).optional(),
    priority: z.enum(PRIORITIES).optional(),
    timeout_s: z.number().int().positive().optional(),
    max_budget_usd: z.number().nonnegative().optional(),
    auto_commit_push: z.boolean().optional(),
    followup_of: PublicId.optional(),
    parent_source: PublicId.optional(),
    /** 预上传图片 id（POST /api/uploads 返回）；创建时落为任务附件（images ≤ 20） */
    image_ids: z.array(z.number().int().min(0)).max(20).optional(),
  })
  .strict();

/**
 * 任务链条节点（前置任务追溯）：GET /api/tasks/:publicId 响应随附 `chain` 的节点 DTO。
 * chain = followup_of 谱系全量视图（祖先 → 当前任务 → 后代，含分支）；
 * 节点只含导航所需最小字段，完整数据经各自详情端点获取。
 */
export const TaskChainNodeSchema = z
  .object({
    public_id: PublicId,
    title: z.string().max(TITLE_MAX),
    status: z.enum(TASK_STATUSES),
    created_at: z.string(),
    /** 源任务 public 编号；null = 链头（或悬空/跨用户引用不可解析） */
    followup_of: PublicId.nullable(),
  })
  .strict();
export type TaskChainNode = z.infer<typeof TaskChainNodeSchema>;

export const MessageReplySchema = z
  .object({ content: z.string().min(1).max(TEXT_MAX), option: z.string().max(300).optional() })
  .strict();

export const ScheduleRequestSchema = z
  .object({
    name: z.string().min(1).max(200),
    cron: z.string().min(1).max(200),
    timezone: z.string().min(1).max(100),
    prompt_template: z.string().min(1).max(TEXT_MAX),
    project_id: z.number().int().min(0),
    agent_id: z.number().int().min(0).optional(),
  })
  .strict();

export const AgentCreatedResponseSchema = z
  .object({
    agent: z
      .object({ id: z.number().int(), name: z.string().max(200), key_mask: z.string().max(64), project_id: z.number().int() })
      .strict(),
    token: z.string().min(20).max(200),
  })
  .strict();

/**
 * 系统通知 DTO（通知中心模块）：GET /api/notifications 列表项。
 * task_public_id/task_title 由 notifications LEFT JOIN tasks 得出（导航跳转用；
 * 悬空引用 → null，前端退化为纯文本展示）；read_at null = 未读。
 */
export const NotificationSchema = z
  .object({
    id: z.number().int(),
    type: z.enum(NOTIFICATION_TYPES),
    task_public_id: PublicId.nullable(),
    task_title: z.string().max(TITLE_MAX).nullable(),
    body: z.string().max(1000).nullable(),
    read_at: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();
export type NotificationDTO = z.infer<typeof NotificationSchema>;

export const NotificationsResponseSchema = z
  .object({
    notifications: z.array(NotificationSchema).max(200),
    unread_count: z.number().int().nonnegative(),
  })
  .strict();
export type NotificationsResponse = z.infer<typeof NotificationsResponseSchema>;