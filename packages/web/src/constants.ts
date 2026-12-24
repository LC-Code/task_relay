import { KANBAN_LANES, type KanbanLane, type NotificationType, type Priority, type TaskStatus } from '@taskrelay/shared';

/** 看板泳道顺序（与 shared KANBAN_LANES 单一事实源对齐） */
export const LANE_ORDER = Object.keys(KANBAN_LANES) as KanbanLane[];

export const LANE_LABELS: Record<KanbanLane, string> = {
  pending_claim: '待认领',
  executing: '执行中',
  waiting_confirm: '待确认',
  delivered: '交付',
  terminated: '终止',
};

/** 看板泳道说明（T-40）：泳道标题下的浅色小字——该泳道语义 + 用户在此能做什么 */
export const LANE_DESC: Record<KanbanLane, string> = {
  pending_claim: '新建任务在此等待在线 Agent 认领；待认领任务可编辑',
  executing: 'Agent 已认领并执行中：打开详情可看实时进度、发消息或答复提问',
  waiting_confirm: 'Agent 发来提问等待你的答复：打开详情点选选项或回复消息后继续执行',
  delivered: '已交付任务：结果摘要、代码 diff 与提交记录在详情中留档',
  terminated: '终止态任务（失败/已取消/已中断）：可归档留档或接续为新任务',
};

export const STATUS_LABELS: Record<TaskStatus, string> = {
  pending: '等待认领',
  assigned: '已派发',
  running: '执行中',
  waiting_confirm: '待确认',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

export const PRIORITY_LABELS: Record<Priority, string> = {
  low: '低',
  medium: '中',
  high: '高',
  urgent: '紧急',
};

/** 聊天错误码 → 中文指引（实时对话场景需友好提示；未知码经 chatErrorText 回落原文） */
export const CHAT_ERROR_LABELS: Record<string, string> = {
  no_agent_online: '当前项目暂无在线 Agent，请确认 Agent 已连接后重试',
  turn_in_progress: 'Agent 还在回复上一条消息，请稍候…',
  session_not_active: '会话不是进行中状态（已转化归档或已结束），不可转为任务',
  chat_session_occupied: '会话已被其他进行中任务占用，请先处理该任务',
  chat_session_bound: '会话正随任务执行（伴随频道），请先处理任务再结束会话',
  session_closed: '会话已结束（只读留档），不可发消息或转任务',
  message_cap: '本会话消息已达上限，请先创建任务后再发起新沟通',
  not_found: '沟通会话不存在或已被删除',
  source_not_found: '接续任务编号不存在或无权访问（须为同项目内自己的任务），请检查后重试',
  chat_session_cap: '活跃沟通会话过多，请到会话中心结束部分进行中的会话后重试',
  project_not_selected: '请先选择项目（沟通内容在项目仓库内进行）',
  project_not_found: '项目不存在或已被删除',
  no_messages: '还没有对话内容，请先发送至少一条消息',
  parse_failed: '总结解析失败，请重试或手动填写',
  timeout: 'Agent 响应超时，请重试',
  busy: '该机器正在升级维护窗口，请稍后重发',
  workdir_not_allowed: 'Agent 未授权该项目的仓库目录，请检查 Agent 配置',
  missing_session_id: 'Agent 执行未返回会话标识，请重发',
  upload_not_found: '图片不存在或无权访问，请重新上传后重试',
  image_too_large: '单张聊天图片不能超过 5MB，请压缩后重试',
  image_cap: '每条消息最多 3 张图片',
  not_image: '仅支持图片文件（png/jpeg/webp/gif）',
  upload_failed: '图片上传失败，请重试',
  size_exceeded: '图片超过大小上限，请压缩后重试',
};

/** 聊天会话状态标签（T-β 三态）：会话中心徽章与筛选文案 */
export const CHAT_STATUS_LABELS: Record<string, string> = {
  active: '进行中',
  converted: '已转化',
  closed: '已结束',
};

/** 聊天错误码 → 中文指引：精确匹配 → executor_error 前缀族（附细节）→ 原文回落 */
export function chatErrorText(code: string | null | undefined): string {
  if (!code) return '发送失败';
  const exact = CHAT_ERROR_LABELS[code];
  if (exact) return exact;
  if (code.startsWith('executor_error')) {
    const detail = code.slice('executor_error'.length).replace(/^:?\s*/, '');
    return detail ? `Agent 执行失败：${detail}` : 'Agent 执行失败，请重试';
  }
  return code;
}

/** 系统通知类型标签（与 shared NOTIFICATION_TYPES 单一事实源对齐） */
export const NOTIFICATION_LABELS: Record<NotificationType, string> = {
  task_done: '任务完成',
  task_failed: '任务失败',
  task_waiting_confirm: '任务待确认',
};

/** 核心时区（Intl.supportedValuesOf 不含 'UTC' 别名，必须显式兜底） */
const CORE_TIMEZONES = ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'Europe/London', 'America/New_York'];

/** 时区选项：核心列表 + Intl 全量（去重）；环境不支持 Intl 时回退核心列表 */
export function timezoneOptions(): string[] {
  let intlList: string[] = [];
  try {
    intlList = Intl.supportedValuesOf('timeZone');
  } catch {
    intlList = [];
  }
  const merged = [...CORE_TIMEZONES];
  for (const tz of intlList) {
    if (!merged.includes(tz)) merged.push(tz);
  }
  return merged;
}