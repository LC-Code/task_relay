import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CHAT_SEARCH_Q_MAX,
  ChatInjectConfirmRequestSchema,
  ChatMessageEditRequestSchema,
  ChatMessagePostSchema,
  CreateChatSessionRequestSchema,
} from '@taskrelay/shared';
import { authenticateBearer } from '../auth/middleware.js';
import { getAgentById, getProject } from '../db/repositories.js';
import * as chatService from '../services/chat-service.js';
import { parseCaps } from '../services/upgrade-service.js';
import { wsHub } from '../ws/gateway.js';

/**
 * 需求沟通聊天 REST 端点（创建任务前与 Agent 澄清需求）。
 * IDOR 总规则：:id 资源路由与 body 引用一律按调用者归属校验，违者 404（not_found 语义）。
 * 派发编排：路由层选 agent（DB online）→ wsHub.agentConnected 复核活连接 → 服务层落库组帧 → agentSend。
 * 实时性：Agent 回传落库后 gateway 推 USER_PUSH `chat.event` 帧（P1 第 8 帧）；
 * GET /api/chat/sessions/:id 轮询保留作断线重连校准/降级兜底。
 */

const pre = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
  await authenticateBearer(req, reply);
};

function notFound(reply: FastifyReply): void {
  void reply.code(404).send({ error: 'not_found' });
}

/** 派发前置（T-135 指定/绑定优先 + 离线回退）：preferred（创建指定/会话绑定）Agent 在线且连接
 *  存活 → 用它；否则按 id 序回退项目内首个在线+连接存活的 Agent；皆无 → null（调用方 409
 *  no_agent_online）。回退后的绑定更新（chat_sessions.agent_id = 实际派发 Agent）在服务层
 *  回合事务内落库；连接存活复核经 wsHub.agentConnected（DB online 但断连的不算可用） */
function resolveDispatchAgent(req: FastifyRequest, projectId: number, preferredAgentId: number | null): number | null {
  if (preferredAgentId !== null) {
    const agent = getAgentById(req.server.db, preferredAgentId);
    if (agent && agent.user_id === req.user!.id && agent.project_id === projectId && wsHub.agentConnected(preferredAgentId)) {
      return preferredAgentId;
    }
  }
  for (const id of chatService.listOnlineChatAgentIds(req.server.db, projectId, req.user!.id)) {
    if (wsHub.agentConnected(id)) return id;
  }
  return null;
}

/** 指定 Agent 归属校验（T-135 IDOR）：不存在/他人/跨项目 → false（调用方 404 not_found，不落库不派发） */
function agentBelongsToProject(req: FastifyRequest, projectId: number, agentId: number): boolean {
  const agent = getAgentById(req.server.db, agentId);
  return !!agent && agent.user_id === req.user!.id && agent.project_id === projectId;
}

/** 中断能力判定（T-137）：当前可派发 Agent（绑定优先、离线回退）声明 chat_cancel cap → true；
 *  无在线 Agent / 旧 agent 无 cap → false（web 隐藏中断按钮，降级不产生半态）。
 *  与 cancel 端点同判定（端点兜底 409 cancel_unsupported） */
function chatCancelSupported(req: FastifyRequest, projectId: number, preferredAgentId: number | null): boolean {
  const agentId = resolveDispatchAgent(req, projectId, preferredAgentId);
  if (agentId === null) return false;
  return parseCaps(getAgentById(req.server.db, agentId)?.caps_json).includes('chat_cancel');
}

/** 服务层错误码 → HTTP 状态（not_found/project_not_found/source_not_found/upload_not_found → 404；
 *  image_too_large/invalid_request → 400；cap → 429；其余回合冲突 → 409） */
function errorStatus(code: string): number {
  if (code === 'not_found' || code === 'project_not_found' || code === 'source_not_found' || code === 'upload_not_found') return 404;
  if (code === 'image_too_large' || code === 'invalid_request') return 400;
  if (code === 'chat_session_cap' || code === 'inject_cap') return 429;
  return 409;
}

/** :id 解析（非正整数 → 404 not_found）；签名取结构子集兼容各路由的泛型 Params */
function parseSessionId(req: { params: { id: string } }, reply: FastifyReply): number | null {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    notFound(reply);
    return null;
  }
  return id;
}

export async function chatRoutes(app: FastifyInstance): Promise<void> {
  /** 会话列表（T-63 会话中心）：属主全部会话（active 优先 + updated_at 倒序，≤100 条），
   *  可选 project_id / status 过滤（恢复接续入口 = 会话中心按项目浏览 active 会话）；
   *  可选 q 关键字检索（T-81）：主题（summary title）∪ 消息正文 LIKE，限本人会话，
   *  命中行携 match（内容片段/主题标识）；超长 → 400 invalid_request（防全表 LIKE 滥用） */
  app.get<{ Querystring: { project_id?: string; status?: string; q?: string } }>('/api/chat/sessions', { preHandler: pre }, (req, reply) => {
    let projectId: number | undefined;
    if (req.query.project_id !== undefined) {
      const n = Number(req.query.project_id);
      if (!Number.isInteger(n) || n <= 0) return notFound(reply);
      // 归属校验（他人项目 → 404 project_not_found，同创建路径语义）
      if (!getProject(req.server.db, n, req.user!.id)) return reply.code(404).send({ error: 'project_not_found' });
      projectId = n;
    }
    let status: 'active' | 'converted' | 'closed' | undefined;
    if (req.query.status !== undefined) {
      if (req.query.status !== 'active' && req.query.status !== 'converted' && req.query.status !== 'closed') {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      status = req.query.status;
    }
    let q: string | undefined;
    if (req.query.q !== undefined) {
      const raw = req.query.q.trim();
      if (raw.length > CHAT_SEARCH_Q_MAX) return reply.code(400).send({ error: 'invalid_request' });
      if (raw !== '') q = raw;
    }
    return { sessions: chatService.listChatSessionsForUser(req.server.db, req.user!.id, { projectId, status, q }) };
  });

  /** 创建聊天会话（绑定项目；活跃会话上限 429 chat_session_cap；
   *  followup_of 可选=T-编号：接续场景归属+同项目校验，违者 404 source_not_found。
   *  first_message 可选（T-α 草稿态首条消息建会话）：携带时原子完成建会话+落首条+派发
   *  chat_assign（任一步校验失败不落库，零孤儿）；无在线 Agent → 409 no_agent_online（不建）；
   *  不携带 = 旧调用兼容（仅建会话，201 {session}） */
  app.post('/api/chat/sessions', { preHandler: pre }, async (req, reply) => {
    const parsed = CreateChatSessionRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const { project_id, followup_of, first_message } = parsed.data;
    // 指定 Agent 归属校验（T-135）：非本项目/他人/不存在 → 404 not_found（不落库不派发）
    const specifiedAgentId = parsed.data.agent_id ?? null;
    if (specifiedAgentId !== null && !agentBelongsToProject(req, project_id, specifiedAgentId)) {
      return notFound(reply);
    }
    if (first_message) {
      // 空文本且无图 → 400（与消息端点同语义；纯图消息合法）
      if (first_message.content.trim() === '' && (first_message.image_ids?.length ?? 0) === 0) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      // 派发优先指定 Agent（在线+连接存活）；离线回退任一在线 Agent——绑定=实际派发 Agent 落库
      const agentId = resolveDispatchAgent(req, project_id, specifiedAgentId);
      if (agentId === null) return reply.code(409).send({ error: 'no_agent_online' });
      const res = chatService.createChatSessionWithFirstMessageForUser(req.server.db, req.user!.id, project_id, first_message.content, agentId, {
        followupOf: followup_of,
        imageIds: first_message.image_ids,
      });
      if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
      wsHub.agentSend(agentId, res.dispatch.frame);
      return reply.code(201).send({ session: chatService.toChatSessionDTO(req.server.db, res.session), message: chatService.toChatMessageDTO(res.message) });
    }
    // 不带首条消息旧路径：不派发——指定 Agent 仅落绑定（后续回合派发时仍优先绑定 Agent）
    const res = chatService.createChatSessionForUser(req.server.db, req.user!.id, project_id, followup_of, specifiedAgentId);
    if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
    return reply.code(201).send({ session: chatService.toChatSessionDTO(req.server.db, res.session) });
  });

  /** 会话详情 + 全量消息（轮询主读路径；closed 会话仍可读历史） */
  app.get<{ Params: { id: string } }>('/api/chat/sessions/:id', { preHandler: pre }, (req, reply) => {
    const id = parseSessionId(req, reply);
    if (id === null) return;
    const res = chatService.listChatSessionForUser(req.server.db, req.user!.id, id);
    if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
    return {
      session: chatService.toChatSessionDTO(req.server.db, res.session),
      messages: res.messages.map(chatService.toChatMessageDTO),
      last_id: res.last_id,
      // T-137 中断按钮能力（可派发 Agent 声明 chat_cancel cap；web 据此隐藏/显示中断按钮）
      cancel_supported: chatCancelSupported(req, res.session.project_id, res.session.agent_id ?? null),
    };
  });

  /** 打开会话上报已读（T-115 未读角标）：已读游标推进到会话当前最大消息 id（任意 kind），
   *  列表 unread_count 随之清零；非属主/不存在 → 404。幂等：重复上报游标只前进不后退。
   *  读侧操作不 bump updated_at（不影响列表排序）；无 body（服务端自算 MAX(id)，防伪造/乱序） */
  app.post<{ Params: { id: string } }>('/api/chat/sessions/:id/read', { preHandler: pre }, (req, reply) => {
    const id = parseSessionId(req, reply);
    if (id === null) return;
    if (!chatService.markChatSessionRead(req.server.db, req.user!.id, id)) return notFound(reply);
    // T-126 跨端实时清零：游标推进成功后向账号所有者全部连接推 session_read 合成行
    // （不落库；各端收到即清零未读徽标，含本上报端自身——pushUser 触达属主全部连接）
    wsHub.pushUser(req.user!.id, { type: 'chat.event', session_id: id, message: chatService.buildSessionReadMessage(id) });
    return reply.code(204).send();
  });

  /** 关闭会话（人工弃置；T-β）：仅未绑定的 active 会话可关——绑定任务存续期为伴随频道,
   *  人工「结束」禁用（非终态任务绑定 → 409 chat_session_bound,先处理任务：取消/等待完成）;
   *  converted（已转化归档）不可弃置 → 409 session_not_active（接续入口保留在归档态）;
   *  closed 幂等再关仍 204 */
  app.delete<{ Params: { id: string } }>('/api/chat/sessions/:id', { preHandler: pre }, (req, reply) => {
    const id = parseSessionId(req, reply);
    if (id === null) return;
    const session = chatService.getChatSessionRow(req.server.db, id, req.user!.id);
    if (!session) return notFound(reply);
    if (session.status !== 'active') {
      if (session.status === 'closed') return reply.code(204).send(); // 幂等：再关仍 ok
      return reply.code(409).send({ error: 'session_not_active' }); // converted：归档态不可人工弃置
    }
    if (chatService.countActiveBoundTasks(req.server.db, id) > 0) {
      return reply.code(409).send({ error: 'chat_session_bound' }); // 绑定期禁用人工结束（先处理任务）
    }
    chatService.closeChatSession(req.server.db, id);
    reply.code(204).send();
  });

  /** 发送用户消息：无在线 Agent → 409 no_agent_online（不落行）；回合冲突 → 409；
   *  image_ids 可选（≤3 张预上传图片）：归属违者 404 upload_not_found、单张超 5MB → 400 image_too_large；
   *  纯图消息合法（content 空 + 带图），空文本且无图 → 400 */
  app.post<{ Params: { id: string }; Body: unknown }>('/api/chat/sessions/:id/messages', { preHandler: pre }, async (req, reply) => {
    const id = parseSessionId(req, reply);
    if (id === null) return;
    const parsed = ChatMessagePostSchema.safeParse(req.body);
    if (!parsed.success || (parsed.data.content.trim() === '' && (parsed.data.image_ids?.length ?? 0) === 0)) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const db = req.server.db;
    const session = chatService.getChatSessionRow(db, id, req.user!.id);
    if (!session) return notFound(reply);
    // 派发优先绑定 Agent（T-135）；离线回退任一在线——绑定更新由服务层回合事务落库
    const agentId = resolveDispatchAgent(req, session.project_id, session.agent_id ?? null);
    if (agentId === null) return reply.code(409).send({ error: 'no_agent_online' });
    const res = chatService.postChatMessageForUser(db, req.user!.id, id, parsed.data.content, agentId, parsed.data.image_ids);
    if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
    wsHub.agentSend(agentId, res.dispatch.frame);
    return reply.code(201).send({ message: chatService.toChatMessageDTO(res.message) });
  });

  /** 中断当前回合（T-137）：web 中断按钮 → 归属校验 → 可派发 Agent caps 判定（旧 agent 无
   *  chat_cancel cap → 409 cancel_unsupported，不产生半态）→ 用户行置 cancelled + 下发
   *  chat_cancel 帧（agent 终止 CLI 子进程后回 chat_cancelled 补 partial 原文）→ chat.event 推属主。
   *  无 pending 行 → 409 no_pending_turn（重复中断幂等无副作用）；无在线 Agent → 409 no_agent_online */
  app.post<{ Params: { id: string } }>('/api/chat/sessions/:id/cancel', { preHandler: pre }, (req, reply) => {
    const id = parseSessionId(req, reply);
    if (id === null) return;
    const db = req.server.db;
    const session = chatService.getChatSessionRow(db, id, req.user!.id);
    if (!session) return notFound(reply);
    const agentId = resolveDispatchAgent(req, session.project_id, session.agent_id ?? null);
    if (agentId === null) return reply.code(409).send({ error: 'no_agent_online' });
    if (!parseCaps(getAgentById(db, agentId)?.caps_json).includes('chat_cancel')) {
      return reply.code(409).send({ error: 'cancel_unsupported' });
    }
    const res = chatService.cancelChatTurnForUser(db, req.user!.id, id);
    if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
    wsHub.agentSend(agentId, { type: 'chat_cancel', chat_id: id, message_id: res.message.id });
    wsHub.pushUser(req.user!.id, { type: 'chat.event', session_id: id, message: chatService.toChatMessageDTO(res.message) });
    return { message: chatService.toChatMessageDTO(res.message) };
  });

  /** 编辑重发（T-137）：用户消息原址覆盖（edited_at 标记）+ 新内容续起新回合（resume 会话上下文
   *  不丢）；守卫同发消息（active + 无在跑回合）；行守卫：user/message/非 pending（在跑回合先
   *  中断再编辑）→ 409 not_editable。无在线 Agent → 409 no_agent_online（不覆盖） */
  app.post<{ Params: { id: string; messageId: string }; Body: unknown }>(
    '/api/chat/sessions/:id/messages/:messageId/edit',
    { preHandler: pre },
    async (req, reply) => {
      const id = parseSessionId(req, reply);
      if (id === null) return;
      const messageId = Number(req.params.messageId);
      if (!Number.isInteger(messageId) || messageId <= 0) return notFound(reply);
      const parsed = ChatMessageEditRequestSchema.safeParse(req.body);
      if (!parsed.success || parsed.data.content.trim() === '') return reply.code(400).send({ error: 'invalid_request' });
      const db = req.server.db;
      const session = chatService.getChatSessionRow(db, id, req.user!.id);
      if (!session) return notFound(reply);
      const agentId = resolveDispatchAgent(req, session.project_id, session.agent_id ?? null);
      if (agentId === null) return reply.code(409).send({ error: 'no_agent_online' });
      const res = chatService.editChatMessageForUser(db, req.user!.id, id, messageId, parsed.data.content, agentId);
      if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
      wsHub.agentSend(agentId, res.dispatch.frame);
      wsHub.pushUser(req.user!.id, { type: 'chat.event', session_id: id, message: chatService.toChatMessageDTO(res.message) });
      return { message: chatService.toChatMessageDTO(res.message) };
    },
  );

  /** 注入/忽略确认（T-δ）：判定卡片按钮动作——inject=确认注入任务线程（置 queued + 任务线程留痕
   *  + task_inject 下发 + task.message 推送；agent 离线不拒——hello 重连对账重发）；ignore=仅留会话。
   *  守卫错误码：invalid_state（非 confirm 态）/task_not_active（绑定任务已终态）/
   *  inject_cap（queued≥5 频控，429）/inject_unsupported（agent 无 inject 能力） */
  app.post<{ Params: { id: string; messageId: string }; Body: unknown }>(
    '/api/chat/sessions/:id/messages/:messageId/inject',
    { preHandler: pre },
    async (req, reply) => {
      const id = parseSessionId(req, reply);
      if (id === null) return;
      const messageId = Number(req.params.messageId);
      if (!Number.isInteger(messageId) || messageId <= 0) return notFound(reply);
      const parsed = ChatInjectConfirmRequestSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
      const res = chatService.confirmChatInject(req.server.db, req.user!.id, id, messageId, parsed.data.action);
      if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
      if (res.dispatch) {
        wsHub.agentSend(res.dispatch.agentId, res.dispatch.frame);
        if (res.taskMessage) {
          // 任务线程留痕实时下行（详情时间线；同 question 消息推送形态）
          wsHub.pushUser(res.taskMessage.userId, {
            type: 'task.message',
            task_id: res.taskMessage.taskPublicId,
            message: res.taskMessage.row,
          });
        }
      }
      return { message: chatService.toChatMessageDTO(res.message) };
    },
  );

  /** 复活会话并携首条消息（T-80 接续复活）：converted 会话发起接续任务时，首条消息发出即
   *  converted → active + 落首条 + 派发 chat_assign（单事务，任一步失败不落库不复活）；
   *  仅 converted 放行（active 走消息端点；closed 人工弃置不复活 → 409 session_not_active）；
   *  无在线 Agent → 409 no_agent_online（不落行不复活）；纯图消息合法，空文本且无图 → 400。
   *  复活≠绑定：绑定发生在接续任务创建时；此处会话回 active 未绑定，放弃建任务无损 */
  app.post<{ Params: { id: string }; Body: unknown }>('/api/chat/sessions/:id/revive', { preHandler: pre }, async (req, reply) => {
    const id = parseSessionId(req, reply);
    if (id === null) return;
    const parsed = ChatMessagePostSchema.safeParse(req.body);
    if (!parsed.success || (parsed.data.content.trim() === '' && (parsed.data.image_ids?.length ?? 0) === 0)) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const db = req.server.db;
    const session = chatService.getChatSessionRow(db, id, req.user!.id);
    if (!session) return notFound(reply);
    // 派发优先绑定 Agent（T-135）；离线回退任一在线——绑定更新由服务层复活事务落库
    const agentId = resolveDispatchAgent(req, session.project_id, session.agent_id ?? null);
    if (agentId === null) return reply.code(409).send({ error: 'no_agent_online' });
    const res = chatService.reviveChatSessionWithFirstMessageForUser(db, req.user!.id, id, parsed.data.content, agentId, {
      imageIds: parsed.data.image_ids,
    });
    if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
    wsHub.agentSend(agentId, res.dispatch.frame);
    // T-133 复活实时收敛：复活成功后向会话属主推 chat.event 帧（复用 T-126 读帧/agent 回传既有推送管道，
    // 协议帧不变）——接续对话框首条消息气泡即显、不等 Agent 首帧应答（web 复活分支本地追加为双保险，同 id 幂等）
    wsHub.pushUser(req.user!.id, { type: 'chat.event', session_id: id, message: chatService.toChatMessageDTO(res.message) });
    return reply.code(201).send({ session: chatService.toChatSessionDTO(db, res.session), message: chatService.toChatMessageDTO(res.message) });
  });

  /** 「从对话生成」：总结请求元回合（转写直入 prompt）；无对话内容 → 409 no_messages */
  app.post<{ Params: { id: string } }>('/api/chat/sessions/:id/summarize', { preHandler: pre }, async (req, reply) => {
    const id = parseSessionId(req, reply);
    if (id === null) return;
    const db = req.server.db;
    const session = chatService.getChatSessionRow(db, id, req.user!.id);
    if (!session) return notFound(reply);
    // 派发优先绑定 Agent（T-135）；离线回退任一在线——绑定更新由服务层事务落库
    const agentId = resolveDispatchAgent(req, session.project_id, session.agent_id ?? null);
    if (agentId === null) return reply.code(409).send({ error: 'no_agent_online' });
    const res = chatService.requestChatSummaryForUser(db, req.user!.id, id, agentId);
    if (!res.ok) return reply.code(errorStatus(res.code)).send({ error: res.code });
    wsHub.agentSend(agentId, res.dispatch.frame);
    return reply.code(201).send({ message_id: res.message.id });
  });
}