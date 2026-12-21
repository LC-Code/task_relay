import type Database from 'better-sqlite3';
import type { NotificationType } from '@taskrelay/shared';
import { insertNotification } from '../db/repositories.js';
import type { NotificationRow } from '../db/types.js';

/**
 * 系统通知服务（通知中心模块）：任务关键状态事件 → 属主通知行。
 * 创建时机与状态迁移同路径（task-service handleComplete/handleFail、gateway question），
 * 保证「状态已迁、通知必达」；实时性不加推送帧（用户 WS 事件钉死 7 个），
 * Web 端由既有 task.status / task.message 帧驱动 REST 校准刷新。
 */

/** 通知 body 摘录上限（shared NotificationSchema body ≤1000，留模板前缀余量） */
const BODY_MAX = 500;

/** 正文摘录：空白折叠为单行 + 超长截断（尾部省略号计入上限，恒 ≤ max）；空 → null */
export function excerpt(text: string | null | undefined, max: number = BODY_MAX): string | null {
  if (!text) return null;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return null;
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1)}…`;
}

export interface CreateTaskNotificationInput {
  user_id: number;
  task_id: number;
  type: NotificationType;
  /** 通知正文素材（结果摘要 / 失败原因 / 问题内容）；内部做摘录 */
  detail?: string | null;
}

export function createTaskNotification(db: Database.Database, input: CreateTaskNotificationInput): NotificationRow {
  return insertNotification(db, {
    user_id: input.user_id,
    task_id: input.task_id,
    type: input.type,
    body: excerpt(input.detail),
  });
}