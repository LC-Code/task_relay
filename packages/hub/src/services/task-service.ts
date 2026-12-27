import type Database from 'better-sqlite3';
import {
  canCancel,
  canTransition,
  isAcceptanceSvgFilename,
  isDraftSvgFilename,
  isSupersededSvgFilename,
  isTerminal,
  PRIORITIES,
  SVG_MIME,
  TASK_ATTACHMENT_MIMES,
  type Priority,
  type TaskStatus,
} from '@taskrelay/shared';
import {
  assignTask,
  createTask,
  getAgentById,
  getProject,
  getTask,
  getTaskByPublicId,
  insertArtifact,
  listMessages,
  listTaskEvents,
  resolveNotificationsForTask,
  updateTaskStatus,
} from '../db/repositories.js';
import type { ChatMessageRow, ChatSessionRow, TaskRow, UploadRow } from '../db/types.js';
import { resolveAssignWorkdir } from './workdir.js';
import { buildExecutionHistoryBlock } from './execution-history.js';
import { createTaskNotification } from './notification-service.js';
import {
  buildChatContextBlock,
  collectChatImageIds,
  convertChatSession,
  countActiveBoundTasks,
  dropQueuedInjects,
  getChatSessionRow,
  hasActivePendingTurn,
  reactivateChatSession,
  recordTaskProgress,
} from './chat-service.js';

/**
 * 任务服务层：状态机唯一执行点（主表=shared TASK_TRANSITIONS）、终止态守卫、
 * 上下文烘入、并发派发。IDOR：所有入口先做 user 归属校验（404 语义=not_found）。
 */

export type ServiceResult<T = object> = { ok: true } & T | { ok: false; code: string };

export interface CreateTaskForUserInput {
  project_id: number;
  title: string;
  description?: string | null;
  priority?: string;
  timeout_s?: number | null;
  max_budget_usd?: number | null;
  auto_commit_push?: boolean;
  followup_of?: string | null;
  parent_source?: string | null;
  /** 预上传图片 id（POST /api/uploads）；建任务时转写为 artifacts（kind=screenshot） */
  image_ids?: number[];
  /** 会话 SVG 围栏转存产物（chat-svg.materializeChatSvgUploads 生成，服务端内部派生不入 DTO）：
   *  uploads 行 id + 定稿标记；建任务时与 image_ids/聊天图片合并转任务附件 */
  chat_svg?: ReadonlyArray<{ id: number; final: boolean }>;
  /** 需求沟通聊天会话 id（POST /api/chat/sessions）：「转化」绑定——沟通记录烘入 assign prompt，
   *  会话转为任务伴随频道保持 active（任务存续期可继续沟通；不再关闭，T-β） */
  chat_session_id?: number | null;
  /** 指定执行 Agent 内部 id（T-135）：须属本用户本项目（归属校验违者 not_found）；落库 tasks.agent_id
   *  后派发只派给该 Agent——其离线时任务排队等待上线、不回落其他 Agent；缺省 = 系统自选 */
  agent_id?: number | null;
}

/** assign 帧图片附件元数据（Agent 经 GET /api/agent/artifacts/:id 下载） */
export interface AssignAttachment {
  id: number;
  filename: string;
  mime_type: string;
  size: number;
}

export interface AssignPayload {
  task_id: string;
  prompt: string;
  workdir: string;
  session_id?: string;
  timeout_s?: number;
  max_budget_usd?: number;
  /** 任务级自动提交推送旗标（DB 0/1 → bool）；agent 据此条件提交 */
  auto_commit_push?: boolean;
  /** 任务图片附件（仅图片 mime；无附件时省略键） */
  attachments?: AssignAttachment[];
  /** 伴随会话内部 id（T-γ）：任务绑定聊天会话时下发——Agent 回传 chat_progress 帧寻址用；
   *  未绑定任务省略（Agent 零 chat_progress 行为） */
  chat_id?: number;
}

const SUMMARY_MAX = 800;
const MSG_CONTENT_MAX = 300;
const MSG_RECENT_MAX = 10;
/** 任务进度收尾摘要内容截断（T-γ complete/failed 固定事件附带的 result/error 摘录长度） */
const PROGRESS_SUMMARY_MAX = 200;
/** 任务图片附件总额上限：显式 image_ids + 聊天图片 + 会话 SVG 转存合并去重后 ≤20
 *  （与 CreateTaskRequestSchema image_ids max 同量级；超限按优先级截断，定稿验收样例优先保） */
const TASK_IMAGE_TOTAL_MAX = 20;

export function createTaskForUser(
  db: Database.Database,
  userId: number,
  input: CreateTaskForUserInput,
): ServiceResult<{ task: TaskRow }> {
  if (!getProject(db, input.project_id, userId)) return { ok: false, code: 'project_not_found' };
  for (const ref of [input.followup_of, input.parent_source]) {
    if (ref) {
      const src = getTaskByPublicId(db, ref);
      if (!src || src.user_id !== userId) return { ok: false, code: 'source_not_found' };
    }
  }
  // 指定 Agent 归属校验（T-135）：不存在/他人/跨项目 → not_found（IDOR 404 语义，不落库不派发）
  if (input.agent_id !== undefined && input.agent_id !== null) {
    const agent = getAgentById(db, input.agent_id);
    if (!agent || agent.user_id !== userId || agent.project_id !== input.project_id) {
      return { ok: false, code: 'not_found' };
    }
  }
  // 聊天会话转化校验（T-β 伴随频道模型；全部前置通过才建任务，与 image_ids 同批防半途失败）：
  // ① 不存在/他人/跨项目 → 404 语义 chat_session_not_found（跨项目拒收防错误仓库上下文烘入）；
  // ② 须 active：closed（人工弃置）不可转化 → 409 session_not_active；converted（已转化归档）
  //    仅接续场景（followup_of 非空）放行——接续复活（T-80）：任务创建成功后会话回 active 并
  //    绑定接续任务，沟通记录经 buildChatContextBlock 全量烘入；非接续带 converted 仍 409；
  // ③ 有进行中回合（Agent 回复中）→ 409 turn_in_progress（稍候再转，与 summarize 同语义）；
  // ④ 无其他非终态任务占用（伴随频道独占）→ 409 chat_session_occupied
  let chatImageIds: number[] = [];
  let revivableConverted = false;
  if (input.chat_session_id !== undefined && input.chat_session_id !== null) {
    const chat = getChatSessionRow(db, input.chat_session_id, userId);
    if (!chat || chat.project_id !== input.project_id) return { ok: false, code: 'chat_session_not_found' };
    const followupMode = input.followup_of !== null && input.followup_of !== undefined;
    if (chat.status !== 'active') {
      if (!(followupMode && chat.status === 'converted')) return { ok: false, code: 'session_not_active' };
      revivableConverted = true;
    }
    if (hasActivePendingTurn(db, chat.id)) return { ok: false, code: 'turn_in_progress' };
    if (countActiveBoundTasks(db, chat.id) > 0) return { ok: false, code: 'chat_session_occupied' };
    // 完整转存：会话消息引用的图片随建任务一并转存为任务附件（screenshot 通道——执行 Agent
    // 经 assign 帧 attachments 元数据直接可见；聊天沟通记录块中注记文件名与之呼应）
    chatImageIds = collectChatImageIds(db, input.chat_session_id);
  }
  // 会话 SVG 围栏转存（chat-svg.materializeChatSvgUploads 已前置落盘+建行+按方面降级旧定稿）：
  // 当前定稿优先于草稿/降级旧定稿
  const chatSvgs = input.chat_svg ?? [];
  const finalSvgIds = chatSvgs.filter((s) => s.final).map((s) => s.id);
  const draftSvgIds = chatSvgs.filter((s) => !s.final).map((s) => s.id);
  // 图片引用校验分档（T-91）：显式 image_ids（客户端预上传）维持严格归属校验（不存在/他人 →
  // 404 语义，防用户明示选择的图片被静默丢弃、避免任务已建而图片半途失败）；服务端派生引用
  // （会话图片、会话 svg 转存）在源任务建任务转写删除 uploads 行后残留悬空 id——行缺失即跳过
  // 该引用不报错（否则已转化会话永远无法再建接续任务）
  const lookupUpload = (uid: number): UploadRow | undefined =>
    db.prepare('SELECT * FROM uploads WHERE id = ? AND user_id = ?').get(uid, userId) as UploadRow | undefined;
  const explicitIds = [...new Set(input.image_ids ?? [])];
  const explicitUploads: UploadRow[] = [];
  for (const uid of explicitIds) {
    const up = lookupUpload(uid);
    if (!up) return { ok: false, code: 'upload_not_found' };
    explicitUploads.push(up);
  }
  // 合并去重 + 总额 ≤20：显式 image_ids → 定稿 svg（验收基线优先保）→ 聊天图片 → 草稿 svg；
  // 派生引用先解析（缺失行跳过、不占总额配额）再合并截断
  const derivedIds = [...new Set([...finalSvgIds, ...chatImageIds, ...draftSvgIds])].filter(
    (uid) => !explicitIds.includes(uid),
  );
  const derivedUploads: UploadRow[] = [];
  for (const uid of derivedIds) {
    const up = lookupUpload(uid);
    if (up) derivedUploads.push(up);
  }
  const uploads = [...explicitUploads, ...derivedUploads].slice(0, TASK_IMAGE_TOTAL_MAX);
  // 建任务 + 会话绑定/复活 + followup 谱系 + 附件转写单事务提交（复活与绑定原子生效，T-80；
  // createTask 内嵌事务由 better-sqlite3 以 savepoint 展开不冲突）。revive 须在引用清除前：
  // 复活守卫只看会话自身 status，清除副作用不影响，仅保证半途失败时全部回滚不留半态
  const row = db.transaction(() => {
    const created = createTask(db, {
      user_id: userId,
      project_id: input.project_id,
      title: input.title,
      description: input.description ?? null,
      priority: input.priority ?? 'medium',
      permission_mode: null,
      timeout_s: input.timeout_s ?? null,
      max_budget_usd: input.max_budget_usd ?? null,
      auto_commit_push: input.auto_commit_push === false ? 0 : 1,
      followup_of: null,
      parent_source: null,
      chat_session_id: input.chat_session_id ?? null,
      agent_id: input.agent_id ?? null,
    });
    // 聊天会话生命周期（T-β）：绑定即「转化」——会话保持 active 成为任务伴随频道（不再关闭；
    // 沟通记录已烘入本任务 assign prompt）；其他任务对本会话的残留引用清除（转化独占绑定，
    // 唯残留来源 = 软解绑的 cancelled 任务行——其引用被本任务取代，重排队恢复绑定判据失效）
    if (input.chat_session_id) {
      // 接续复活（T-80）：converted 会话经接续建任务回 active（先复活再清残留，同一事务）
      if (revivableConverted) reactivateChatSession(db, input.chat_session_id);
      db.prepare('UPDATE tasks SET chat_session_id = NULL WHERE chat_session_id = ? AND id != ?').run(
        input.chat_session_id,
        created.id,
      );
    }
    // followup_of/parent_source 存内部 id（public_id 已由服务层校验归属）
    if (input.followup_of) {
      const src = getTaskByPublicId(db, input.followup_of);
      db.prepare('UPDATE tasks SET followup_of = ? WHERE id = ?').run(src!.id, created.id);
    }
    if (input.parent_source) {
      const src = getTaskByPublicId(db, input.parent_source);
      db.prepare('UPDATE tasks SET parent_source = ? WHERE id = ?').run(src!.id, created.id);
    }
    // 图片/SVG 线框转写为任务附件（(task_id,sha256) 去重；storage_path 复用内容寻址路径；
    // svg 定稿以文件名约定识别——final-<消息id>.svg，见 shared svg.ts），随后删除预上传行
    for (const up of uploads) {
      const dup = db.prepare('SELECT id FROM artifacts WHERE task_id = ? AND sha256 = ?').get(created.id, up.sha256);
      if (!dup) {
        insertArtifact(db, {
          task_id: created.id,
          user_id: userId,
          filename: up.filename,
          title: null,
          kind: 'screenshot',
          mime_type: up.mime_type,
          size: up.size,
          storage_path: up.storage_path,
          sha256: up.sha256,
        });
      }
      db.prepare('DELETE FROM uploads WHERE id = ?').run(up.id);
    }
    return created;
  })();
  return { ok: true, task: getTask(db, row.id, userId) as TaskRow };
}

/**
 * 可视化验收指令块（所有 assign prompt 统一追加）：要求执行方完成后实测并以
 * TASK_RELAY_FILE 标记回传效果图（存 .taskrelay/screenshots/，Agent 侧推断 kind=effect），
 * 使平台方在任务详情「效果图」区看到实际交付效果。
 */
export const VISUAL_ACCEPTANCE_BLOCK = [
  '【可视化验收 · 平台自动追加】',
  '实现完成后必须实际测试验证成果，并把实际效果的效果图回传给中继平台：',
  '1. 若任务涉及界面/可视化效果：启动应用，用无头浏览器（如 chromium --headless --screenshot=<文件> <url>，或 Playwright）截取关键页面与状态，保存到工作目录下 .taskrelay/screenshots/（该目录已排除出成果快照与自动提交，不会污染 diff）；',
  '2. 在最终回答里（代码围栏之外）用标记行逐行声明每张效果图的绝对路径：TASK_RELAY_FILE: <截图路径>。平台会自动上传为效果图（kind=effect）并在任务详情「效果图」区展示；',
  '3. 结果摘要中逐张说明效果图验证了什么实际效果；',
  '4. 若任务完全不涉及界面，无需截图，但摘要须说明验证方式与结论。',
].join('\n');

/**
 * 探索纪律块（T-8）：新任务 session_id 为 NULL → runner 不 resume，执行方以全新会话零先验启动；
 * 无护栏时每个任务都重新通读全项目建立理解（探索成本重复支付）。与 VISUAL_ACCEPTANCE_BLOCK
 * 一样统一追加到所有 assign prompt；机器级部署选项（~/.claude/CLAUDE.md / 目标仓库 CLAUDE.md）
 * 见 docs/agent-discipline.md。
 */
export const DISCIPLINE_BLOCK = [
  '【探索纪律 · 平台自动追加】',
  '本任务由中继平台派发、无头执行器运行（新任务为全新会话，无先前记忆）。为控制探索成本、避免重复通读项目，遵守以下纪律：',
  '1. 先利用既有信息：上方「项目近期执行记录」、源任务摘要（如有）与项目根 CLAUDE.md（若有，会话启动已自动加载）即你的项目地图——不要重复验证其中已说明的内容；',
  '2. 用定向搜索（Glob/Grep 按关键词与路径）定位任务相关文件，严禁通读全项目目录或逐文件全量阅读；',
  '3. 只读与任务直接相关的文件及其直接调用链；用 git log --oneline -20 与 git show <提交号> 了解近期变更，不通读历史代码；',
  '4. 若搜索后仍无法定位相关入口，停止扩大探索，用 TASK_RELAY_ASK 标记行向任务发起方提问（可附 TASK_RELAY_OPTION 行给出候选项），不要靠通读全库猜测。',
].join('\n');

/**
 * 语言纪律块（T-97）：所有 assign prompt 统一追加（置末尾）——执行上下文以英文为主
 * （代码/工具输出/系统 prompt），无显式约束时线程回复漂移成英文或中英混排。约束目标：
 * 线程所有面向用户的文字（中间旁白/result_summary/CHAT_PROGRESS 行/ASK 提问）用简体中文
 * 叙述；代码、标识符、文件路径、命令、错误信息原文保留英文，技术名词中英混排可接受。
 */
export const LANGUAGE_DISCIPLINE_BLOCK = [
  '【语言纪律 · 平台自动追加】',
  '任务线程所有面向用户的文字输出——中间旁白、结果摘要（result_summary）、进度标记行、TASK_RELAY_ASK 提问——一律用简体中文叙述；',
  '代码、标识符、文件路径、命令、错误信息原文保留英文，技术名词中英混排（如「复用 reviveMode 判断」）可接受，但禁止整段英文叙述。',
].join('\n');

/**
 * 完成总结纪律块（T-109）：result_summary 是交付报告而非过程流水——无约束时执行方把过程叙事
 * （写测试/实现/排障细节）整段塞进摘要，人类真正关心的结论（改了什么、怎么改、为什么这么解决）
 * 被埋没且排版混乱；过程信息在线程进度与执行记录里已有，复述属重复。格式钉死 Markdown 分节
 * 四段：结论 / 根因（修问题类必写）/ 解决方式 / 改动清单+验证。统一追加到所有 assign prompt。
 */
export const SUMMARY_DISCIPLINE_BLOCK = [
  '【完成总结纪律 · 平台自动追加】',
  '最终结果摘要（result_summary）是交付报告而非过程流水：直接回答「改了什么、怎么改、为什么这么解决」；',
  '摘要用 Markdown 分节组织（### 小标题 + 列表/表格），固定四段：',
  '1. ### 结论：一句话说明做了什么改动/解决了什么；',
  '2. ### 根因（修问题类任务必写）：问题为何发生；',
  '3. ### 解决方式：怎么改、为何选此方式；',
  '4. ### 改动与验证：改动清单按模块行为级叙述并对应到文件路径；验证结论一两句（如单测全绿 + 提交哈希）。',
  '明确禁止：复述执行过程（写测试/实现/排障细节——线程进度与执行记录里已有）；贴测试数/覆盖率数字/命令日志。',
].join('\n');

/**
 * 伴随会话进度纪律块（T-γ）：任务绑定聊天会话（chat_session_id 非空）时追加——指示执行方在
 * 关键里程碑以 CHAT_PROGRESS: <一句话> 标记行向伴随会话回传进展（runner 最终输出层解析 →
 * chat_progress 帧 → 会话时间线「任务进度卡片」）。未绑定任务不追加（Agent 零 chat_progress 行为）。
 */
export const CHAT_PROGRESS_DISCIPLINE_BLOCK = [
  '【伴随会话进度 · 平台自动追加】',
  '本任务绑定有需求沟通会话（伴随频道）：执行进展会实时同步到该会话，供任务发起方了解进度。',
  '在关键里程碑用独立标记行向伴随会话报告一句话进展：',
  'CHAT_PROGRESS: <一句话进展>',
  '约定：',
  '1. 节点建议：探索完成 / 方案定稿 / 实现完成 / 测试通过 / 准备提交 / 遇到阻塞（全任务约 5-15 条，重质不重量）；',
  '2. 句式建议「<里程碑>：<结论或详情>」（如「测试通过：单元测试全绿，覆盖率达标」），一句话即可，不要多段长文；',
  '3. 标记行独立成行、置于代码围栏之外（围栏内的标记行不会被解析）；重复内容会被去重；',
  '4. 该标记行只用于进度汇报，不影响任务流程与结果（TASK_RELAY_FILE / TASK_RELAY_ASK 等标记行照常）。',
].join('\n');

/**
 * 验收样例块（需求沟通定稿线框转存）：只列每个方面的最新定稿（final-<消息id>.svg 文件名约定，
 * 被同方面新定稿取代的旧定稿已降级为 old-final-*、草稿为 svg-*，二者均不进执行上下文故不列举）。
 * 定稿图已随 assign 帧 attachments 下发（Agent 下载后本地路径在 prompt 开头【任务参考图片】块），
 * 此处点名要求 Read 对照、作为验收标准执行。无定稿附件 → null（纯草稿会话不产生验收块）。
 */
function buildAcceptanceSamplesBlock(db: Database.Database, task: TaskRow): string | null {
  const rows = db
    .prepare("SELECT filename FROM artifacts WHERE task_id = ? AND mime_type = 'image/svg+xml' ORDER BY id ASC")
    .all(task.id) as Array<{ filename: string }>;
  const finals = rows.map((r) => r.filename).filter(isAcceptanceSvgFilename);
  if (finals.length === 0) return null;
  return [
    '【验收样例 · 需求沟通定稿图转存】',
    '本任务附件含需求沟通阶段经用户确认定稿的 SVG 线框图（每个方面仅最新定稿入列；已随 assign 帧 attachments 下发，本地路径见 prompt 开头【任务参考图片】块；SVG 为文本矢量源码，用 Read 工具直接查看）：',
    `- 定稿（验收基线，共 ${finals.length} 张）：${finals.join('、')}——实现完成后的界面结构与布局须与定稿线框一致，这是任务验收标准的一部分；`,
  ].join('\n');
}

/** 上下文烘入（接续主机制）：任务标题行恒定置首（【任务】T-xxx · 标题）+ 源摘要≤800 + 源线程最近
 *  10 条≤300/条 + 需求沟通记录（建前聊天，如有）+ Hub 级执行记录（排除源任务）；描述为空/纯空白时
 *  【本次要做】内容兜底为标题（仅标题任务可被有意义执行）；末尾统一追加探索纪律块 + 可视化验收块
 *  + 完成总结纪律块 + 语言纪律块（T-8：新会话免通读全项目；T-109：摘要交付报告化；
 *  T-97：线程回复统一简体中文叙述） */
export function buildAssignPrompt(db: Database.Database, task: TaskRow): string {
  const bodyRaw = task.description ?? '';
  // 描述为空/纯空白 → 【本次要做】内容兜底为标题：不出现空指令块（assign 帧 prompt.min(1) 恒满足）
  const body = bodyRaw.trim() === '' ? task.title : bodyRaw;
  // 任务标题行恒定烘入（有描述的任务也带标题，Agent 始终有任务名语境）
  const titleLine = `【任务】${task.public_id} · ${task.title}`;
  const refPublicId = task.followup_of ?? task.parent_source;
  const parts: string[] = [];
  // 需求沟通记录：建任务前与 Agent 的对话（总结+最近消息），作为任务起始上下文
  const chatBlock = buildChatContextBlock(db, task.chat_session_id, task.user_id);
  if (chatBlock) parts.push(chatBlock);
  if (refPublicId !== null) {
    const refRow = db.prepare('SELECT id FROM tasks WHERE id = ?').get(refPublicId) as { id: number } | undefined;
    const source = refRow ? getTask(db, refRow.id, task.user_id) : null;
    if (source) {
      parts.push(`【源任务摘要 · 自动生成】#${source.public_id} · ${source.title} · ${source.status}`);
      const summary = (source.result_summary ?? source.description ?? '').slice(0, SUMMARY_MAX);
      if (summary) parts.push(summary);
      const { messages } = listMessages(db, source.id, -1, MSG_RECENT_MAX);
      if (messages.length > 0) {
        parts.push('【最近线程消息】');
        for (const m of messages) {
          parts.push(`- [${m.author_type} ${m.kind}] ${m.content.slice(0, MSG_CONTENT_MAX)}`);
        }
      }
    }
  }
  // Hub 级执行记录：本项目近期终态任务；接续任务排除源任务（源摘要块已覆盖，避免重复烘入）
  const history = buildExecutionHistoryBlock(db, task, refPublicId !== null ? [refPublicId] : []);
  if (history) parts.push(history);
  // 结构恒定：标题行 →（上下文块，如有）→【本次要做】→ 正文（描述或标题兜底）
  const context = parts.length > 0 ? `${parts.join('\n')}\n\n` : '';
  const base = `${titleLine}\n\n${context}【本次要做】\n${body}`;
  const acceptance = buildAcceptanceSamplesBlock(db, task);
  // 伴随会话进度纪律块（T-γ）：仅绑定会话的任务追加（否则 Agent 零 chat_progress 行为）
  const progressBlock = task.chat_session_id !== null ? CHAT_PROGRESS_DISCIPLINE_BLOCK : null;
  return `${base}${acceptance ? `\n\n${acceptance}` : ''}${progressBlock ? `\n\n${progressBlock}` : ''}\n\n${DISCIPLINE_BLOCK}\n\n${VISUAL_ACCEPTANCE_BLOCK}\n\n${SUMMARY_DISCIPLINE_BLOCK}\n\n${LANGUAGE_DISCIPLINE_BLOCK}`;
}

/** 派发优先级排序 SQL 片段：urgent 最高；序由 shared PRIORITIES 派生（单一事实源），越靠前 rank 越小 */
const PRIORITY_ORDER_SQL = `CASE priority ${PRIORITIES.map(
  (p, i) => `WHEN '${p}' THEN ${PRIORITIES.length - 1 - i}`,
).join(' ')} ELSE ${PRIORITIES.length - 1} END`;

/** 并发派发：agent 的 assigned+running 计数 < max_concurrency 时按优先级派发 pending（同项目）；
 *  优先级降序（urgent > high > medium > low）、同优先级按创建序 FIFO；
 *  exclude：对账"待终态确认"的任务 id 集合（completed_pending 申报未 flush 前禁派） */
export function dispatchNext(db: Database.Database, agentId: number, exclude: ReadonlySet<string> = new Set()): AssignPayload | null {
  const agent = getAgentById(db, agentId);
  if (!agent) return null;
  const active = db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE agent_id = ? AND status IN ('assigned','running')")
    .get(agentId) as { n: number };
  if (active.n >= agent.max_concurrency) return null;
  // T-135 指定 Agent 排队语义：创建时指定 agent_id 的任务只派给该 Agent——其离线时任务保持
  // pending 排队等待上线（不回落其他 Agent）；未指定（NULL）任务任何同项目在线 Agent 可领
  const candidates = db
    .prepare(
      `SELECT * FROM tasks WHERE project_id = ? AND status = 'pending' AND archived_at IS NULL
       AND (agent_id IS NULL OR agent_id = ?)
       ORDER BY ${PRIORITY_ORDER_SQL}, id ASC LIMIT 20`,
    )
    .all(agent.project_id, agentId) as TaskRow[];
  const next = candidates.find((t) => !exclude.has(t.public_id));
  if (!next) return null;
  // T-131 workdir 三级链先于 assignTask 解析：皆缺 → 派发被拒（任务保持 pending 不产僵尸 assigned），
  // 报错信息明确（agent/项目标识 + 配置指引）；hub 日志浮出供运维定位
  const project = getProject(db, next.project_id, next.user_id);
  let workdir: string;
  try {
    workdir = resolveAssignWorkdir(agent, project);
  } catch (err) {
    console.warn(`[taskrelay-hub] dispatch rejected: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const changes = assignTask(db, next.id, next.user_id, agentId);
  if (changes !== 1) return null;
  // 任务附件（用户上传截图 + 会话转存 SVG 线框）：TASK_ATTACHMENT_MIMES 白名单（内联四类
  // 位图 + svg），Agent 下载后烘入执行；svg 直接打开的脚本风险由净化 + 下载路由 CSP sandbox 兜底。
  // 执行上下文定稿过滤（T-111）：会话 svg 的草稿（svg-*）与被降级的旧定稿（old-final-*）不进
  // assign 帧（过程产物占 token 且误导照旧稿实现；侧边栏仍全量展示供人回溯）；用户上传截图与
  // 当前定稿（final-*）照常下发
  const placeholders = TASK_ATTACHMENT_MIMES.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, filename, mime_type, size FROM artifacts WHERE task_id = ? AND mime_type IN (${placeholders}) ORDER BY id ASC LIMIT 50`,
    )
    .all(next.id, ...TASK_ATTACHMENT_MIMES) as AssignAttachment[];
  const attachments = rows.filter(
    (a) => a.mime_type !== SVG_MIME || !(isDraftSvgFilename(a.filename) || isSupersededSvgFilename(a.filename)),
  );
  return {
    task_id: next.public_id,
    prompt: buildAssignPrompt(db, next),
    workdir,
    session_id: next.session_id ?? undefined,
    timeout_s: next.timeout_s ?? undefined,
    max_budget_usd: next.max_budget_usd ?? undefined,
    auto_commit_push: next.auto_commit_push === 1,
    ...(attachments.length > 0 ? { attachments } : {}),
    // T-γ 伴随会话：绑定会话任务下发 chat_id（chat_progress 帧回传寻址）；未绑定省略
    ...(next.chat_session_id !== null ? { chat_id: next.chat_session_id } : {}),
    // 注（T-114）：assign 帧契约冻结（第三方审计钉死键集）——项目合入配置（merge_branch 有效值/
    // test_command）经 GET /api/agent/project-config 由 Agent 锁占用时拉取，不随帧下发
  };
}

function byPublicId(db: Database.Database, publicId: string, userId?: number): TaskRow | null {
  const task = getTaskByPublicId(db, publicId);
  if (!task) return null;
  if (userId !== undefined && task.user_id !== userId) return null;
  return task;
}

/** started：仅 assigned→running（对账分支由 reconcile 服务单独处理）。
 *  T-γ 固定事件：绑定会话任务落「开始执行」进度消息（runner 侧时机——CLI 会话就绪即报，
 *  与 chat_progress 里程碑同管道；progress 返回供 gateway 推 chat.event） */
export function handleStarted(db: Database.Database, publicId: string, sessionId: string): ServiceResult<{ progress: ChatMessageRow | null }> {
  const task = byPublicId(db, publicId);
  if (!task) return { ok: false, code: 'not_found' };
  if (task.status !== 'assigned' || !canTransition(task.status as TaskStatus, 'running')) {
    return { ok: false, code: 'bad_transition' };
  }
  updateTaskStatus(db, task.id, task.user_id, ['assigned'], 'running');
  db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(sessionId, task.id);
  const progress = recordTaskProgress(db, task, 'started', `任务 ${publicId} 开始执行`);
  return { ok: true, progress };
}

/** 执行中实时 diff 快照（T-79 乙）：task_live_diff 帧最新态 → tasks.live_diff 列覆盖式更新。
 *  语义为「最新态」非事件流水：不落 task_events、无 seq；迟到/竞态安全（last-writer-wins）。
 *  终态守卫：终态后 diff_snapshot 权威，拒绝迟到帧（agent 终态帧后已停发）。 */
export function handleLiveDiff(db: Database.Database, publicId: string, diff: string, truncated: boolean): ServiceResult {
  const task = byPublicId(db, publicId);
  if (!task) return { ok: false, code: 'not_found' };
  if (isTerminal(task.status as TaskStatus)) return { ok: false, code: 'terminal_state' };
  db.prepare('UPDATE tasks SET live_diff = ?, live_diff_truncated = ?, live_diff_at = ? WHERE id = ?').run(
    diff,
    truncated ? 1 : 0,
    new Date().toISOString(),
    task.id,
  );
  return { ok: true };
}

/** complete：running/waiting_confirm→done（waiting_confirm 收 complete=问题作废）；终止态守卫。
 *  T-γ 收尾时序：完成进度消息（附 result_summary 摘要）先落库——会话仍 active——
 *  随后才转 converted（保证收尾摘要在归档会话内可见，重进会话可读）。
 *  T-δ：终态取消 pending 注入（queued→dropped，随任务结束作废）。 */
export function handleComplete(
  db: Database.Database,
  publicId: string,
  payload: { session_id: string; result: string; cost_usd?: number; model_usage?: Record<string, unknown>; num_turns?: number; diff?: string; commits?: Array<{ sha: string; message: string }> },
): ServiceResult<{ progress: ChatMessageRow | null; droppedInjects: ChatMessageRow[] }> {
  const task = byPublicId(db, publicId);
  if (!task) return { ok: false, code: 'not_found' };
  if (isTerminal(task.status as TaskStatus) || !canTransition(task.status as TaskStatus, 'done')) {
    return { ok: false, code: 'terminal_state' };
  }
  updateTaskStatus(db, task.id, task.user_id, [task.status], 'done');
  // T-79 乙：终态落 diff_snapshot 权威成果，清 live_diff 执行中快照（web 收进结果卡「变更与提交」）
  db.prepare(
    `UPDATE tasks SET result_summary = ?, cost_usd = ?, model_usage_json = ?, num_turns = ?,
       diff_snapshot = ?, commits_json = ?, live_diff = NULL, live_diff_truncated = NULL, live_diff_at = NULL
     WHERE id = ?`,
  ).run(
    payload.result,
    payload.cost_usd ?? null,
    payload.model_usage ? JSON.stringify(payload.model_usage) : null,
    payload.num_turns ?? null,
    payload.diff ?? null,
    payload.commits ? JSON.stringify(payload.commits) : null,
    task.id,
  );
  // T-γ 固定事件（complete，hub 侧终态收尾）：先落库（会话仍 active）、后转 converted
  const progress = recordTaskProgress(db, task, 'complete', `任务完成：${payload.result.slice(0, PROGRESS_SUMMARY_MAX)}`);
  // T-δ 终态取消 pending 注入（先于会话转 converted——dropped 行随 chat.event 下行可见）
  const droppedInjects = dropQueuedInjects(db, task.chat_session_id);
  // 会话伴随收尾（T-β）：绑定会话 → converted（归档只读+接续入口；仅 active 行生效）
  convertChatSession(db, task.chat_session_id);
  // 系统通知：任务完成 → 属主通知中心（与状态迁移同路径，通知必达）
  createTaskNotification(db, { user_id: task.user_id, task_id: task.id, type: 'task_done', detail: payload.result });
  return { ok: true, progress, droppedInjects };
}

/** fail：非终止态→failed（reason 入 error 列）。
 *  T-γ 固定事件（failed，hub 侧终态收尾）：出错摘要先落库、后转 converted（同 handleComplete 时序）。
 *  T-δ：终态取消 pending 注入（同 handleComplete）。 */
export function handleFail(db: Database.Database, publicId: string, reason: string, detail?: string): ServiceResult<{ progress: ChatMessageRow | null; droppedInjects: ChatMessageRow[] }> {
  const task = byPublicId(db, publicId);
  if (!task) return { ok: false, code: 'not_found' };
  if (isTerminal(task.status as TaskStatus) || !canTransition(task.status as TaskStatus, 'failed')) {
    return { ok: false, code: 'terminal_state' };
  }
  updateTaskStatus(db, task.id, task.user_id, [task.status], 'failed');
  const failText = detail ? `${reason}: ${detail}` : reason;
  // T-79 乙：终态清 live_diff 执行中快照（同 handleComplete）
  db.prepare('UPDATE tasks SET error = ?, live_diff = NULL, live_diff_truncated = NULL, live_diff_at = NULL WHERE id = ?').run(failText, task.id);
  // T-γ 固定事件（failed）：先落库、后转 converted
  const progress = recordTaskProgress(db, task, 'failed', `任务失败：${failText.slice(0, PROGRESS_SUMMARY_MAX)}`);
  // T-δ 终态取消 pending 注入
  const droppedInjects = dropQueuedInjects(db, task.chat_session_id);
  // 会话伴随收尾（T-β）：绑定会话 → converted（同 handleComplete）
  convertChatSession(db, task.chat_session_id);
  // 系统通知：任务失败 → 属主通知中心（body=失败原因摘录）
  createTaskNotification(db, {
    user_id: task.user_id,
    task_id: task.id,
    type: 'task_failed',
    detail: failText,
  });
  return { ok: true, progress, droppedInjects };
}

/** cancel：可取消集合→cancelled；返回 wasRunning/agent_id 供 WS 层发 cancel 帧。
 *  会话软解绑（T-β）：绑定会话回 active（可聊、可改需求再转化）；任务行保留 chat_session_id
 *  引用——重排队时若会话仍 active 且未被其他任务占用则恢复绑定（伴随上下文延续）。
 *  T-δ：终态取消 pending 注入（任务取消即作废，重排队后如仍需要可重新确认新消息）。 */
export function cancelTask(
  db: Database.Database,
  publicId: string,
  userId: number,
): ServiceResult<{ wasRunning: boolean; agent_id: number | null; progress: ChatMessageRow | null; droppedInjects: ChatMessageRow[] }> {
  const task = byPublicId(db, publicId, userId);
  if (!task) return { ok: false, code: 'not_found' };
  if (!canCancel(task.status as TaskStatus)) return { ok: false, code: 'not_cancellable' };
  updateTaskStatus(db, task.id, task.user_id, [task.status], 'cancelled');
  // T-79 乙：终态清 live_diff 执行中快照（取消后重跑由 requeue 重置，双保险）
  db.prepare('UPDATE tasks SET live_diff = NULL, live_diff_truncated = NULL, live_diff_at = NULL WHERE id = ?').run(task.id);
  // 会话软解绑回 active（T-β；正常伴随期会话本就 active——防御性收尾 converted 态）
  reactivateChatSession(db, task.chat_session_id);
  // T-γ 固定事件（cancelled，hub 侧——取消终态由 hub 先置、runner 帧无法回传；
  // pending 未派发即取消等 runner 缺位场景同样覆盖）
  const progress = recordTaskProgress(db, task, 'cancelled', `任务 ${publicId} 已取消`);
  // T-δ 终态取消 pending 注入
  const droppedInjects = dropQueuedInjects(db, task.chat_session_id);
  return { ok: true, wasRunning: task.status === 'running', agent_id: task.agent_id, progress, droppedInjects };
}

/**
 * answer：waiting_confirm→running；question 消息标记 answered。
 * 注（T-28）：agent 离线时 answer 帧无法送达，任务由看门狗宽限期置 interrupted 浮出
 * （client-connection §1.3 既定语义，tp-watchdog 钉死）；agent 在线但接续失败时由
 * ignored{unknown_task} 兜底置 interrupted（gateway）。
 */
export function answerQuestion(
  db: Database.Database,
  publicId: string,
  userId: number,
  messageId: number,
  option?: string,
): ServiceResult {
  const task = byPublicId(db, publicId, userId);
  if (!task) return { ok: false, code: 'not_found' };
  if (task.status !== 'waiting_confirm') return { ok: false, code: 'not_waiting' };
  const msg = db.prepare('SELECT * FROM messages WHERE id = ? AND task_id = ?').get(messageId, task.id) as
    | { id: number; kind: string; meta_json: string | null }
    | undefined;
  if (!msg || msg.kind !== 'question') return { ok: false, code: 'message_not_found' };
  const meta = msg.meta_json ? (JSON.parse(msg.meta_json) as Record<string, unknown>) : {};
  if (meta.answered === true) return { ok: false, code: 'already_answered' };
  db.prepare('UPDATE messages SET meta_json = ? WHERE id = ?').run(
    JSON.stringify({ ...meta, answered: true, answered_option: option ?? null }),
    msg.id,
  );
  updateTaskStatus(db, task.id, task.user_id, ['waiting_confirm'], 'running');
  // 问题已答复 → 该任务的「待确认」未读通知自动置读（通知不再指向已消解事项）
  resolveNotificationsForTask(db, task.id, ['task_waiting_confirm']);
  return { ok: true };
}

/** requeue：interrupted/cancelled→pending（同任务回队；重派=新建任务走 createTaskForUser+parent_source）。
 *  cancelled 复活边（T-β）：取消任务「重新排队」重跑——绑定会话可用性校验（原会话仍 active
 *  且未被其他非终态任务占用 → 保留绑定，伴随上下文延续；否则清引用无伴随重跑），重跑前
 *  重置执行结果列（旧结果不留——新一轮执行重新回写；session_id 一并清空防 resume 死会话串档） */
export function requeueTask(db: Database.Database, publicId: string, userId: number): ServiceResult {
  const task = byPublicId(db, publicId, userId);
  if (!task) return { ok: false, code: 'not_found' };
  if (!canTransition(task.status as TaskStatus, 'pending')) return { ok: false, code: 'bad_transition' };
  if (task.chat_session_id !== null) {
    const chat = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(task.chat_session_id) as ChatSessionRow | undefined;
    if (chat && chat.status === 'active' && countActiveBoundTasks(db, chat.id, task.id) === 0) {
      // 保留绑定（伴随上下文延续）：计数排除自身（cancelled/interrupted 自身不计占用），=== 0 即无他任务绑定
    } else {
      // 会话被其他非终态任务占用（含他任务 interrupted）/已关（人工弃置）/已转化（他任务终态归档）→ 清引用无伴随重跑
      db.prepare('UPDATE tasks SET chat_session_id = NULL WHERE id = ?').run(task.id);
    }
  }
  updateTaskStatus(db, task.id, task.user_id, [task.status], 'pending');
  db.prepare('UPDATE tasks SET agent_id = NULL WHERE id = ?').run(task.id);
  // 重跑前重置执行结果列：旧一轮的产物/成本/会话记录全部清空，新一轮执行重新回写（含 T-79 live diff 快照）；
  // waiting_since 一并防御性清空（T-110：重排来源 interrupted/cancelled 本就不在待确认停留中；
  // state_log_json 保留——流转记录是追加式历史，重排后新一轮迁移继续追加）
  db.prepare(
    `UPDATE tasks SET result_summary = NULL, error = NULL, cost_usd = NULL, num_turns = NULL,
       model_usage_json = NULL, diff_snapshot = NULL, commits_json = NULL, session_id = NULL,
       started_at = NULL, finished_at = NULL, live_diff = NULL, live_diff_truncated = NULL,
       live_diff_at = NULL, waiting_since = NULL WHERE id = ?`,
  ).run(task.id);
  return { ok: true };
}

export interface UpdateTaskInput {
  title?: string;
  description?: string | null;
  priority?: Priority;
  project_id?: number;
  auto_commit_push?: boolean;
}

/**
 * 编辑任务（待领取治理）：仅 pending（待认领）任务可编辑——被认领/执行后内容冻结
 * （assign prompt 已烘入上下文，改描述不生效且破坏执行一致性）。
 * 状态机零改动（编辑不触发迁移）；IDOR：非属主/不存在 → not_found（404 语义）。
 */
export function updateTaskForUser(
  db: Database.Database,
  userId: number,
  publicId: string,
  patchInput: UpdateTaskInput,
): ServiceResult<{ task: TaskRow }> {
  const task = byPublicId(db, publicId, userId);
  if (!task) return { ok: false, code: 'not_found' };
  if (task.status !== 'pending') return { ok: false, code: 'not_editable' };
  if (patchInput.project_id !== undefined && !getProject(db, patchInput.project_id, userId)) {
    return { ok: false, code: 'project_not_found' };
  }
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patchInput.title !== undefined) {
    sets.push('title = ?');
    params.push(patchInput.title);
  }
  if (patchInput.description !== undefined) {
    sets.push('description = ?');
    params.push(patchInput.description);
  }
  if (patchInput.priority !== undefined) {
    sets.push('priority = ?');
    params.push(patchInput.priority);
  }
  if (patchInput.project_id !== undefined) {
    sets.push('project_id = ?');
    params.push(patchInput.project_id);
  }
  if (patchInput.auto_commit_push !== undefined) {
    sets.push('auto_commit_push = ?');
    params.push(patchInput.auto_commit_push ? 1 : 0);
  }
  if (sets.length > 0) {
    // 状态谓词防御纵深：守卫在写路径再确认一次（防未来异步化后 check-then-write 失效），对齐 archiveTask 写法
    db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ? AND user_id = ? AND status = 'pending'`).run(
      ...params,
      task.id,
      userId,
    );
  }
  const updated = getTask(db, task.id, userId);
  if (!updated) return { ok: false, code: 'not_found' };
  return { ok: true, task: updated };
}

/**
 * 归档（看板治理）：终止态任务（done/failed/cancelled）→ 归档区（archived_at 时间戳）。
 * 归档与执行状态正交——状态机零改动（TASK_TRANSITIONS 不动）；interrupted 非终止态不可归档。
 * 已归档再归档 → already_archived（幂等拒绝，避免覆盖首次归档时间）。
 */
export function archiveTask(db: Database.Database, publicId: string, userId: number): ServiceResult<{ task: TaskRow }> {
  const task = byPublicId(db, publicId, userId);
  if (!task) return { ok: false, code: 'not_found' };
  if (!isTerminal(task.status as TaskStatus)) return { ok: false, code: 'not_terminal' };
  if (task.archived_at !== null) return { ok: false, code: 'already_archived' };
  db.prepare('UPDATE tasks SET archived_at = ? WHERE id = ? AND user_id = ? AND archived_at IS NULL').run(
    new Date().toISOString(),
    task.id,
    userId,
  );
  const updated = getTask(db, task.id, userId);
  if (!updated) return { ok: false, code: 'not_found' };
  return { ok: true, task: updated };
}

/** 解档（重新放入看板）：清 archived_at，状态保持原样（终态任务回板后可接续/复核）。 */
export function unarchiveTask(db: Database.Database, publicId: string, userId: number): ServiceResult<{ task: TaskRow }> {
  const task = byPublicId(db, publicId, userId);
  if (!task) return { ok: false, code: 'not_found' };
  if (task.archived_at === null) return { ok: false, code: 'not_archived' };
  db.prepare('UPDATE tasks SET archived_at = NULL WHERE id = ? AND user_id = ?').run(task.id, userId);
  const updated = getTask(db, task.id, userId);
  if (!updated) return { ok: false, code: 'not_found' };
  return { ok: true, task: updated };
}

/** 事件补传游标（Web after_seq / Agent 重放共用） */
export function listEventsAfter(db: Database.Database, publicId: string, afterSeq: number) {
  const task = getTaskByPublicId(db, publicId);
  if (!task) return [];
  return listTaskEvents(db, task.id, afterSeq);
}