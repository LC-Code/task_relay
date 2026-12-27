import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent, type ReactElement } from 'react';
import { Icon } from './Icon';
import { isTerminal, PRIORITIES, type Priority } from '@taskrelay/shared';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { CHAT_ERROR_LABELS, chatErrorText, PRIORITY_LABELS } from '../constants';
import type { ChatMessage, ChatSession, Project } from '../api/types';
import { Modal } from './Modal';
import { Select } from './Select';
import { AgentChatPanel } from './AgentChatPanel';
import { SessionPickerModal } from './SessionPickerModal';
import { detectChatSummarySettlement, type ChatSummarySettled } from './chatSummary';
import { useIsMobile } from '../hooks/useIsMobile';
import { useOnlineAgents } from '../hooks/useOnlineAgents';
import { navigate } from '../router';

export interface NewTaskDialogProps {
  projects: Project[];
  onClose: () => void;
  onCreated: (publicId: string) => void;
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
  /** 接续模式：项目锁定源项目 + 接续引用锁定源编号 + 描述预填源任务上下文；提交仍走 createTask(followup_of) */
  followupSource?: FollowupSourceInfo;
  /** 项目选择器预填（侧栏项目过滤下默认建到选中项目） */
  defaultProjectId?: number;
  /** 聊天面板轮询间隔毫秒（测试注入小值加速；缺省面板内定 2000） */
  chatPollIntervalMs?: number;
  /** 外部注入已有会话（T-63 会话页「转为任务」入口）：挂载即绑定该会话并展开面板，
   *  项目锁定为会话项目；提交带 chat_session_id → Hub 烘入沟通记录，会话保持 active
   *  成为该任务的伴随频道（T-β：任务存续期间可继续沟通补充需求） */
  initialChatSession?: ChatSession | null;
}

/** 接续源任务（详情页「接续任务」入口传入） */
export interface FollowupSourceInfo {
  /** 源任务编号（public_id） */
  publicId: string;
  /** 源任务标题 */
  title: string;
  /** 源任务描述（工作内容） */
  description: string | null;
  /** 源项目 id：接续任务与源任务同项目（表单项目锁定） */
  projectId: number;
  /** 源任务的需求沟通会话 id（T-80 接续继承候选；null/缺省 = 源任务无会话，走新建通道）。
   *  对话框按会话现状分派：converted→继承复活（首条消息原子复活并绑定）；active 空闲→复用；
   *  active 被占用 / closed / 拉取失败→降级新建（源任务摘要通道，徽章提示原因） */
  chatSessionId?: number | null;
}

/**
 * 接续聊天继承计划（T-80）：打开接续对话框时按源会话现状计算（Hub 四校验的 Web 前置投影，
 * 服务端仍为权威——边界竞态由 409 兜底）。
 * - inherit：复用源会话——revivable=true（converted）首条消息经复活端点原子复活；
 *   revivable=false（active 空闲）首条消息直接进伴随会话；
 * - new：降级新建（T-α 草稿态路径，followup_of 烘源摘要）——reason 供降级徽章提示。
 */
export type FollowupChatPlan =
  | { mode: 'inherit'; sessionId: number; historyCount: number; revivable: boolean }
  | { mode: 'new'; reason: 'closed' | 'occupied' | 'unavailable' | null };

/** 接续模式描述预填：源任务标号 + 任务标题 + 工作内容（源描述；源无描述时省略工作内容块）
 *  + 末尾【本次要做】标签（与 assign prompt 正文块同词；光标定位于标签后，可直接键入接续描述） */
export function buildFollowupDescription(source: FollowupSourceInfo): string {
  const lines = [`【源任务】${source.publicId}`, `【任务标题】${source.title}`];
  const body = source.description?.trim();
  if (body) lines.push('【工作内容】', body);
  lines.push('', '【本次要做】');
  return lines.join('\n');
}

/** 对话框内已预上传的图片（previewUrl 为本地 object URL，可能为空——环境不支持预览时回落文件名） */
interface DialogImage {
  id: number;
  filename: string;
  previewUrl: string;
}

/**
 * 新建任务对话框：字段与 CreateTaskRequestSchema 对齐（.strict() → 只发非空键）。
 * 图片：Ctrl+V 粘贴 / 文件选择 → POST /api/uploads 预上传 → 建任务时 image_ids 转写为附件。
 * 优先级：分段按钮行（替代下拉）；timeout/预算不进表单（Agent 机器级配置缺省兜底）。
 * 接续模式（followupSource）：复用同一表单——项目锁定源项目、接续引用锁定源编号、
 * 描述预填源任务标号/标题/工作内容 + 末尾【本次要做】标签（buildFollowupDescription），
 * 打开即聚焦描述框且光标在标签后——可直接键入接续描述；提交仍走 createTask(followup_of)。
 *
 * 需求沟通聊天（「聊一聊」，T-α 草稿态）：点开只开合面板（不查/不建/不恢复会话——chat_sessions
 * 零新增）；首条消息发出才经原子建会话接口真正建会话（建会话+落首条+派发一步完成，零孤儿）。
 * 首条消息发出前项目可切换（会话未绑定仓库），发出后锁定；同项目已有 active 会话 → 面板顶部
 * 轻提示去 #/chats 会话中心续聊（不再恢复旧会话——旧语境与新建任务无关，避免误消耗）。
 * 发送失败重试幂等：发送前快照该项目 active 会话 id 集，失败后重查、新增者即本次所建 →
 * 绑定复用不重复建。描述框上方「从对话生成」把对话总结回填标题/描述（覆盖式——显式点击
 * 即授权）；提交带 chat_session_id → Hub 把沟通记录烘入任务起始上下文，会话保持 active
 * 成为任务伴随频道（T-β）。
 * 移动端（≤640px）：不渲染内嵌 aside 与「从对话生成」行——「聊一聊」跳 #/chats?new=<项目>
 * 新建会话表单（预选当前项目）并关闭对话框；已绑定会话（转为任务注入）「继续沟通」跳
 * #/chats/:id。
 * 「转为任务」（initialChatSession 注入，T-83 起桌面/移动一致）：挂载即自动总结回填
 * （已有 summary 直接回填不重复请求），总结终态由对话框自身轮询判定（chatSummary.ts 共源）；
 * 创建信息卡与状态提示由内嵌聊天面板按时间线落位渲染（T-104：面板自解析摘要记录行，
 * 对话框不再下发 summaryView）。
 * T-63 会话中心：关闭对话框不删会话——active 会话随时在「会话」页找回续聊，「转为任务」
 * 一步直达（转出后成为该任务的伴随频道）；结束 = 会话页显式操作（T-α 起服务端 24h 懒回收
 * 已移除，空会话不再产生）。
 */
export function NewTaskDialog({
  projects,
  onClose,
  onCreated,
  client,
  followupSource,
  defaultProjectId,
  chatPollIntervalMs,
  initialChatSession = null,
}: NewTaskDialogProps): ReactElement {
  const api = client ?? getDefaultClient();
  const isMobile = useIsMobile();
  const isFollowup = followupSource !== undefined;
  const [projectId, setProjectId] = useState(
    initialChatSession
      ? String(initialChatSession.project_id)
      : followupSource
        ? String(followupSource.projectId)
        : defaultProjectId !== undefined
          ? String(defaultProjectId)
          : '',
  );
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState(followupSource ? buildFollowupDescription(followupSource) : '');
  // T-135 指定执行 Agent：多在线显示选择器（'' = 系统自选）；单在线自动绑定隐藏选择器；零在线隐藏
  const { agents: onlineAgents, loaded: agentsLoaded } = useOnlineAgents(api, projectId);
  const [agentId, setAgentId] = useState('');
  const [priority, setPriority] = useState('');
  const [autoCommit, setAutoCommit] = useState(false);
  const [followupOf, setFollowupOf] = useState(followupSource?.publicId ?? '');
  const [images, setImages] = useState<DialogImage[]>([]);
  const [uploading, setUploading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 需求沟通聊天：会话/面板开关/总结回填状态（initialChatSession 注入 → 绑定并直接展开）。
  // T-α 草稿态：chatOpen 且 chatSession=null = 面板已开、会话未建——首条消息才建会话。
  // T-80 接续继承：chatPlan=inherit 时面板直接挂源会话（inheritSession）——converted 待复活
  //（首条消息走复活端点）/ active 空闲直接续聊；chatSession 仍 null（未复活未绑定），
  // 复活成功后回写为新 active 会话（同 id 平滑转绑定态）
  const [chatSession, setChatSession] = useState<ChatSession | null>(initialChatSession);
  const [inheritSession, setInheritSession] = useState<ChatSession | null>(null);
  const [chatPlan, setChatPlan] = useState<FollowupChatPlan | null>(null);
  const [chatOpen, setChatOpen] = useState(initialChatSession !== null);
  const [summarizeFromId, setSummarizeFromId] = useState<number | null>(null);
  const [summarizing, setSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryNote, setSummaryNote] = useState<string | null>(null);
  // 草稿态轻提示：同项目已有 active 会话 → 面板顶部指引去会话中心（null = 未知/不显示）
  const [existingActives, setExistingActives] = useState<number | null>(null);
  // 选择已有会话弹窗（T-81）：草稿态「改用已有会话」入口打开；选中即绑定（chatSession 回写）
  const [pickerOpen, setPickerOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const imagesRef = useRef<DialogImage[]>([]);
  imagesRef.current = images;

  // T-63：关闭对话框不再删除会话——active 会话在「会话」页随时找回续聊，
  // 结束由会话页显式「结束」操作（T-α 起不再产生空会话，24h 懒回收已移除；cap 防堆积）。

  // 接续模式：打开即聚焦描述框、光标置于末尾（【本次要做】标签后）——可直接键入接续描述。
  // 同时滚到文本框底部：程序化 setSelectionRange 不会触发浏览器自动滚动，不显式 scrollTop
  // 则打开瞬间视图停在预填开头、标签不可见。
  // 有意空依赖（仅挂载时定位一次）：TaskDetailPage 收到 WS 推送重渲染会重建 followupSource 对象，
  // 若依赖该对象会把光标反复拉回末尾、打断用户输入。
  useEffect(() => {
    if (followupSource === undefined) return;
    const el = descriptionRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  }, []);

  // T-135 指定 Agent 绑定派生：单在线自动绑定（选择器隐藏）；多在线时所选 id 不在在线列表
  // （离线/换项目）回系统自选——选择器选项与在线态同步，不出现「选了已离线 Agent」的悬空值
  useEffect(() => {
    if (!agentsLoaded) return;
    if (onlineAgents.length === 1) {
      setAgentId(String(onlineAgents[0].id));
    } else if (agentId !== '' && !onlineAgents.some((a) => a.id === Number(agentId))) {
      setAgentId('');
    }
  }, [agentsLoaded, onlineAgents, agentId]);

  // 卸载时回收全部 object URL（removeImage 单独回收）
  useEffect(
    () => () => {
      for (const im of imagesRef.current) {
        if (im.previewUrl) URL.revokeObjectURL(im.previewUrl);
      }
    },
    [],
  );

  /* ---------- 接续聊天继承计划（T-80）：按源会话现状分派继承/降级 ---------- */

  // 挂载时取源会话详情计算计划（仅接续模式且源任务带会话）：converted→继承复活；
  // active 空闲→复用；active 被占用（绑定非终态任务）/closed/拉取失败→降级新建。
  // Hub 建任务四校验仍为权威：此处分派仅决定面板行为与徽章提示，竞态由 409 兜底
  const followupChatId = isFollowup ? (followupSource?.chatSessionId ?? null) : null;
  useEffect(() => {
    if (followupChatId === null) return;
    let alive = true;
    api
      .getChatSession(followupChatId)
      .then((res) => {
        if (!alive) return;
        const s = res.session;
        const historyCount = res.messages.filter((m) => m.kind === 'message').length;
        if (s.status === 'converted') {
          setInheritSession(s);
          setChatPlan({ mode: 'inherit', sessionId: s.id, historyCount, revivable: true });
        } else if (s.status === 'active') {
          const occupied = s.task != null && !isTerminal(s.task.status);
          if (occupied) {
            setChatPlan({ mode: 'new', reason: 'occupied' });
          } else {
            setInheritSession(s);
            setChatPlan({ mode: 'inherit', sessionId: s.id, historyCount, revivable: false });
          }
        } else {
          setChatPlan({ mode: 'new', reason: 'closed' });
        }
      })
      .catch(() => {
        if (alive) setChatPlan({ mode: 'new', reason: 'unavailable' });
      });
    return () => {
      alive = false;
    };
  }, [api, followupChatId]);

  // 面板实际挂载的会话：用户首条消息建/复活的会话（chatSession）优先，继承会话次之
  const panelSession = chatSession ?? inheritSession;
  const inheritRevivable = chatPlan?.mode === 'inherit' && chatPlan.revivable;
  // 继承会话尚未复活（converted 原始态）：总结元回合会被 Hub 守卫拒（session_closed）——
  // 隐藏「从对话生成」直至首条消息复活；其余链路（草稿/绑定/转为任务注入）不受限
  const summarizeBlocked = inheritRevivable && chatSession === null;
  const effectiveChatId = chatSession?.id ?? (chatPlan?.mode === 'inherit' ? chatPlan.sessionId : null);

  /** 预上传图片：类型客户端粗筛（Hub 魔数为准）；同内容幂等（Hub 去重返回同 id）→ 前端按 id 防重 */
  const uploadFiles = async (files: File[]): Promise<void> => {
    setServerError(null);
    setUploading(true);
    try {
      for (const f of files) {
        if (!f.type.startsWith('image/')) {
          setFormError('仅支持图片文件（png/jpeg/webp/gif）');
          continue;
        }
        try {
          const up = await api.uploadImage(f, f.name || 'image.png');
          let previewUrl = '';
          try {
            if (typeof URL.createObjectURL === 'function') previewUrl = URL.createObjectURL(f);
          } catch {
            /* jsdom 等环境不支持 object URL → 无预览回落文件名 */
          }
          setImages((prev) => (prev.some((im) => im.id === up.id) ? prev : [...prev, { id: up.id, filename: up.filename, previewUrl }]));
        } catch (err) {
          setServerError(err instanceof ApiError ? err.code : 'upload_failed');
        }
      }
    } finally {
      setUploading(false);
    }
  };

  /** Ctrl+V 粘贴截图：clipboardData 中图片文件 → 预上传（文本粘贴不受影响，事件自然落到焦点控件） */
  const onPaste = (e: ClipboardEvent<HTMLFormElement>): void => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length === 0) return;
    e.preventDefault();
    void uploadFiles(files);
  };

  const removeImage = (index: number): void => {
    setImages((prev) => {
      const target = prev[index];
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
  };

  /* ---------- 需求沟通聊天（T-α 草稿态：面板先开、首条消息才建会话） ---------- */

  /** 聊一聊：桌面 = 纯开合面板（草稿态/绑定态/继承态皆然，不查/不建/不恢复会话——chat_sessions
   *  零新增；首条消息发出前项目可切换）。移动端 = 不渲染内嵌面板：跳 #/chats 新建会话
   *  表单并预选当前项目（该表单本就是主题即首条消息、提交才建）；已绑定/继承会话「继续沟通」
   *  跳 #/chats/:id 全屏会话页（继承复活态为 converted 只读——移动端复活链路不做，可查看
   *  历史后回桌面接续，或直接建任务不聊天） */
  const toggleChat = (): void => {
    if (isMobile) {
      const bound = chatSession ?? inheritSession;
      if (bound) {
        onClose();
        navigate(`#/chats/${bound.id}`);
        return;
      }
      onClose();
      navigate(projectId ? `#/chats?new=${projectId}` : '#/chats?new');
      return;
    }
    setChatOpen((v) => !v);
  };

  /** 草稿态轻提示数据源：面板开且未建会话时按所选项目查 active 会话数（>0 → 顶部提示
   *  去会话中心续聊，不阻断）；失败静默（提示非关键路径）。该查询同时也是首条发送
   *  失败重试幂等的 id 快照（见 handleFirstSend）。继承态（T-80，inheritSession 已挂）
   *  本就是在复用会话，不再出「去会话中心」提示 */
  useEffect(() => {
    if (!chatOpen || chatSession !== null || inheritSession !== null || projectId === '') {
      setExistingActives(null);
      return;
    }
    let alive = true;
    api
      .listChatSessions(Number(projectId), 'active')
      .then((list) => {
        if (alive) setExistingActives(list.length);
      })
      .catch(() => {
        if (alive) setExistingActives(null);
      });
    return () => {
      alive = false;
    };
  }, [api, chatOpen, chatSession, inheritSession, projectId]);

  /** 草稿态首条消息：调原子建会话接口（建会话+落首条+派发一步完成）并绑定会话。
   *  发送失败重试幂等：发送前快照该项目既有 active 会话 id 集，失败后重查、新增者即
   *  本次所建（网络层失败但服务端已受理的场景）→ 绑定复用不重复建；无新增 = 真失败
   *  → 抛回原错误由面板提示（输入已回填可重试）。接续编号现值随首条消息下发
   *  （followup_of）：接续入口预填与手动填编号两种场景统一生效 */
  /** 首条消息发送（面板草稿态/复活态回调）。
   *  T-80 继承态：revivable（converted）→ 复活端点原子复活+落首条（成功回写 active 会话，
   *  同 id 平滑转绑定态）；active 空闲 → 普通发消息进伴随会话（面板本地直发，本函数不被调）。
   *  降级新建（草稿态）：原子建会话接口（建会话+落首条+派发一步完成）并绑定会话。
   *  发送失败重试幂等：发送前快照该项目既有 active 会话 id 集，失败后重查、新增者即
   *  本次所建（网络层失败但服务端已受理的场景）→ 绑定复用不重复建；无新增 = 真失败
   *  → 抛回原错误由面板提示（输入已回填可重试）。接续编号现值随首条消息下发
   *  （followup_of）：接续入口预填与手动填编号两种场景统一生效 */
  const handleFirstSend = async (content: string, imageIds?: number[]): Promise<ChatMessage | undefined> => {
    if (chatPlan?.mode === 'inherit') {
      if (chatPlan.revivable) {
        const res = await api.reviveChatSession(chatPlan.sessionId, content, imageIds);
        setInheritSession(res.session);
        setChatSession(res.session);
        setExistingActives(null);
        // T-133 双保险（web 层）：回传落库首条消息行 → 面板复活分支本地追加，气泡即显
        // （WS open 轮询关闭时不等 Agent 首帧应答；同 id 与 chat.event 帧/轮询幂等去重）
        return res.message;
      }
      return;
    }
    if (!projectId) throw new ApiError('项目未选择', 400, 'project_not_selected');
    const pid = Number(projectId);
    const snapshot = new Set((await api.listChatSessions(pid, 'active')).map((s) => s.id));
    try {
      const res = await api.createChatSessionWithMessage(pid, content, {
        followupOf: followupOf.trim() || undefined,
        imageIds,
        // T-135 草稿态建会话同携指定 Agent（会话绑定语义与新建会话表单一致）
        agentId: agentId !== '' ? Number(agentId) : undefined,
      });
      setChatSession(res.session);
      setExistingActives(null);
    } catch (err) {
      try {
        const after = await api.listChatSessions(pid, 'active');
        const created = after.find((s) => !snapshot.has(s.id));
        if (created) {
          const detail = await api.getChatSession(created.id);
          setChatSession(detail.session);
          setExistingActives(null);
          return;
        }
      } catch {
        /* 重查失败 → 按原错误处理 */
      }
      throw err;
    }
  };

  /** 选中已有会话（T-81 选择器回调）：绑定进 chatSession——面板以该会话 id 重挂载为绑定态
   *  （轮询载入历史消息）、项目字段锁定、提交携 chat_session_id 烘入沟通记录；绑定后「改用
   *  已有会话」入口随草稿态消失（不可更换）。弹窗关闭零副作用（✕/遮罩路径不走本函数） */
  const handlePickedSession = (s: ChatSession): void => {
    setChatSession(s);
    setInheritSession(null);
    setChatPlan(null);
    setExistingActives(null);
    setPickerOpen(false);
  };

  /** 从对话生成：发起总结元回合（面板轮询监测终态后经 handleSummarySettled 回填） */
  const handleSummarize = async (): Promise<void> => {
    if (!panelSession || summarizing || summarizeBlocked) return;
    setSummarizing(true);
    setSummaryError(null);
    setSummaryNote(null);
    try {
      const reqId = await api.requestChatSummary(panelSession.id);
      setSummarizeFromId(reqId);
    } catch (err) {
      setSummarizing(false);
      setSummaryError(err instanceof ApiError ? chatErrorText(err.code) : 'summarize_failed');
    }
  };

  /** 总结终态（面板回调）：成功 → 覆盖回填标题/描述 + 记录产物（T-83 创建信息卡展示源）；
   *  失败 → 按钮上方错误提示可重试 */
  const handleSummarySettled = (result: ChatSummarySettled): void => {
    setSummarizing(false);
    setSummarizeFromId(null);
    if (result.ok) {
      setTitle(result.summary.title);
      setDescription(result.summary.description);
      setSummaryNote('已回填标题与描述，可继续修改');
      setSummaryError(null);
    } else {
      setSummaryError(result.error);
      setSummaryNote(null);
    }
  };

  /* ---------- 移动端：无内嵌面板下的总结链路 ---------- */

  const settleRef = useRef(handleSummarySettled);
  settleRef.current = handleSummarySettled;

  /** 移动端总结终态监测：桌面由内嵌 AgentChatPanel 轮询判定，移动端面板不渲染 →
   *  对话框自身轮询会话详情直至终态（判定走共享纯函数 chatSummary.ts，单一事实源） */
  useEffect(() => {
    if (!isMobile || panelSession === null || summarizeFromId === null) return;
    let alive = true;
    let settled = false;
    const tick = async (): Promise<void> => {
      try {
        const res = await api.getChatSession(panelSession.id);
        if (!alive || settled) return;
        const result = detectChatSummarySettlement(res, summarizeFromId);
        if (result) {
          settled = true;
          settleRef.current(result);
        }
      } catch {
        /* 单轮轮询失败静默重试（与面板轮询行为一致，失败经终态上报） */
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), chatPollIntervalMs ?? 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [isMobile, api, panelSession, summarizeFromId, chatPollIntervalMs]);

  /** 「转为任务」（initialChatSession 注入，桌面/移动一致 T-83）：挂载即自动总结回填——
   *  桌面端与移动端去掉手动点击（原 !isMobile 限制移除）：已有 summary 直接回填不重复请求，
   *  否则发起总结请求等终态；失败保留「从对话生成」按钮（桌面表单行 / 聊天流错误提示重试） */
  const autoSummarizedRef = useRef(false);
  useEffect(() => {
    if (!initialChatSession || autoSummarizedRef.current) return;
    autoSummarizedRef.current = true;
    if (initialChatSession.summary) {
      setTitle(initialChatSession.summary.title);
      setDescription(initialChatSession.summary.description);
      setSummaryNote('已回填标题与描述，可继续修改');
      return;
    }
    void handleSummarize();
    // 有意一次性挂载语义：仅 initialChatSession 注入时触发，后续渲染不重复发起
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialChatSession]);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setFormError(null);
    setServerError(null);
    const trimmedTitle = title.trim();
    if (!projectId) {
      setFormError('请选择项目');
      return;
    }
    if (!trimmedTitle) {
      setFormError('标题不能为空');
      return;
    }
    if (uploading) {
      setFormError('图片上传中，请稍候…');
      return;
    }
    setBusy(true);
    try {
      const task = await api.createTask({
        project_id: Number(projectId),
        title: trimmedTitle,
        description: description.trim() || undefined,
        priority: (priority || undefined) as Priority | undefined,
        auto_commit_push: autoCommit,
        followup_of: followupOf.trim() || undefined,
        image_ids: images.length > 0 ? images.map((im) => im.id) : undefined,
        // 聊天会话 → Hub 烘入沟通记录为任务起始上下文；会话转为任务伴随频道保持 active（compact 剔除
        // undefined）。T-80 继承态：effectiveChatId=源会话 id——Hub 对接续场景放行 converted 并
        // 原子复活绑定（未发过消息即提交同样生效；沟通记录全量烘入 assign prompt）
        chat_session_id: effectiveChatId ?? undefined,
        // T-135 指定 Agent（compact 剔除 undefined）：缺省 = 系统自选
        agent_id: agentId !== '' ? Number(agentId) : undefined,
      });
      onCreated(task.public_id);
    } catch (err) {
      // 会话绑定类错误（T-81 并发占用/回合冲突等）走 chatErrorText 人话文案；
      // 其余错误码保持原样（现有错误通道展示）
      const code = err instanceof ApiError ? err.code : 'create_failed';
      setServerError(code in CHAT_ERROR_LABELS ? chatErrorText(code) : code);
    } finally {
      setBusy(false);
    }
  };

  /** 头部徽章（T-80）：继承态绿「将复用源会话（历史 N 条随任务继承）」；降级新建灰蓝 + 悬停原因 */
  const headerBadge = (() => {
    if (!isFollowup || !chatOpen) return undefined;
    if (chatPlan?.mode === 'inherit') {
      return {
        tone: 'reuse' as const,
        text: `将复用 ${followupSource?.publicId ?? ''} 的沟通会话（历史 ${chatPlan.historyCount} 条随任务继承）`,
        title: chatPlan.revivable
          ? '创建接续任务时，已转化的源会话将复活并绑定新任务：沟通记录与图片全量继承为执行上下文，首条消息发出即生效（发送前不复活）'
          : '创建接续任务时将绑定该进行中会话为其伴随频道：沟通记录全量继承为执行上下文',
      };
    }
    if (chatPlan?.mode === 'new') {
      const reason =
        chatPlan.reason === 'closed'
          ? '源会话已结束（人工弃置），不可复用'
          : chatPlan.reason === 'occupied'
            ? '源会话正伴随其他任务执行，不可复用'
            : '源会话状态获取失败';
      return {
        tone: 'new' as const,
        text: '新建会话（源任务摘要已烘入）',
        title: `${reason}——将新建会话沟通，仅源任务摘要烘入任务上下文`,
      };
    }
    return undefined;
  })();

  return (
    <>
    <Modal
      testId={isFollowup ? 'followup-dialog' : 'new-task-dialog'}
      title={isFollowup ? '接续任务' : '新建任务'}
      onClose={onClose}
      aside={
        /* 移动端不渲染内嵌聊天 aside（Modal aside 纵排垫在长表单下方形同无响应）——
           沟通走 #/chats 全屏会话页。key：草稿态 → 首条消息建会话后由 'draft' 换为
           会话 id 重挂载（绑定态轮询/实时帧自然接管，无跨态残留）。
           T-80 继承态：session=源会话（converted 历史照常展示）+ reviveOnFirstSend —
           首条消息经复活端点放行；降级/草稿态 session=null 原建会话路径不变 */
        !isMobile && chatOpen ? (
          <AgentChatPanel
            key={panelSession?.id ?? 'draft'}
            session={panelSession}
            client={api}
            summarizeFromId={summarizeFromId}
            onSummarySettled={handleSummarySettled}
            pollIntervalMs={chatPollIntervalMs}
            onClose={() => setChatOpen(false)}
            onFirstSend={handleFirstSend}
            draftProjectId={projectId === '' ? null : Number(projectId)}
            hasExistingActive={(existingActives ?? 0) > 0}
            reviveOnFirstSend={inheritRevivable}
            headerBadge={headerBadge}
            draftPickAction={
              /* 草稿态「改用已有会话」（T-81）：仅非接续模式提供（接续继承/降级有各自会话语义）；
                 项目未选置灰（弹窗列表按项目检索）。绑定后 panelSession 非 null → 面板草稿态
                 消失，入口随之隐藏（不可更换） */
              !isFollowup
                ? {
                    label: '改用已有会话',
                    onClick: () => setPickerOpen(true),
                    disabled: projectId === '',
                    disabledTitle: '请先选择项目（沟通在该项目的仓库内进行）',
                  }
                : undefined
            }
            onRegenerateSummary={() => void handleSummarize()}
          />
        ) : undefined
      }
    >
      <form onSubmit={(e) => void submit(e)} onPaste={onPaste} className="task-form" data-testid="task-form" noValidate>
        <label htmlFor="nt-project">项目</label>
        <Select
          selectId="nt-project"
          testId="task-project"
          value={projectId}
          disabled={isFollowup || panelSession !== null}
          placeholder="选择项目…"
          options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
          onChange={setProjectId}
        />
        <span className="field-hint">
          {panelSession ? '已发起 Agent 沟通，项目锁定（沟通内容在项目仓库内进行）' : '任务归属的项目：任务将在该项目的仓库目录内执行，看板按项目分组展示'}
        </span>

        {/* T-135 指定执行 Agent：多在线显示选择器（含系统自选）；单在线自动绑定隐藏选择器；
            零在线/未就绪隐藏（= 系统自选语义）。指定后任务只派给该 Agent——离线排队不回落 */}
        {agentsLoaded && onlineAgents.length > 1 ? (
          <>
            <label htmlFor="nt-agent">在线 Agent</label>
            <Select
              selectId="nt-agent"
              testId="task-agent-select"
              value={agentId}
              placeholder="系统自选…"
              disabled={busy}
              options={[{ value: '', label: '系统自选（任一在线 Agent 可领）' }, ...onlineAgents.map((a) => ({ value: String(a.id), label: a.name }))]}
              onChange={setAgentId}
            />
            <span className="field-hint">任务只派给指定 Agent：其离线时任务排队等待上线（不回落其他 Agent）；系统自选 = 任一在线 Agent 可领</span>
          </>
        ) : agentsLoaded && onlineAgents.length === 1 ? (
          <span className="field-hint" data-testid="task-agent-auto-hint">
            该项目仅一个在线 Agent，已自动绑定：{onlineAgents[0].name}（其离线时任务排队等待上线）
          </span>
        ) : null}

        <label htmlFor="nt-title">标题</label>
        <input id="nt-title" data-testid="task-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={500} />
        <span className="field-hint">一句话说明任务内容，展示于看板便签与通知列表</span>

        <div className="label-row">
          <label htmlFor="nt-description">描述</label>
          <button type="button" className="chat-open-btn" data-testid="task-chat-open" onClick={toggleChat}>
            <Icon name="messages-square" />
            {isMobile ? (panelSession ? '继续沟通' : '聊一聊') : chatOpen ? '收起沟通' : '聊一聊'}
          </button>
        </div>
        {/* 移动端不渲染「从对话生成」操作行（转为任务链路由挂载自动总结承接）——
            仅保留总结状态提示一行 */}
        {panelSession !== null && !summarizeBlocked && isMobile ? (
          <div className="chat-gen-row" data-testid="task-chat-mobile-status">
            <span className="hint">
              {summarizing
                ? 'Agent 正在总结对话，稍候自动回填…'
                : summaryError ?? summaryNote ?? '会话已转为任务伴随频道：任务存续期间可继续沟通补充需求'}
            </span>
          </div>
        ) : null}
        {panelSession !== null && !summarizeBlocked && !isMobile ? (
          <div className="chat-gen-row" data-testid="task-chat-gen-row">
            <button type="button" className="chat-gen-btn" data-testid="task-chat-summarize" disabled={summarizing} onClick={() => void handleSummarize()}>
              <Icon name="sparkles" />
              {summarizing ? '生成中…' : '从对话生成'}
            </button>
            <span className="hint" data-testid="task-chat-gen-hint">
              {summarizing
                ? 'Agent 正在总结对话，稍候自动回填…'
                : summaryError
                  ? summaryError
                  : summaryNote ?? '总结对话内容，回填标题与描述（覆盖当前内容）'}
            </span>
          </div>
        ) : null}
        <textarea
          id="nt-description"
          ref={descriptionRef}
          data-testid="task-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={4}
          placeholder="支持 Ctrl+V 粘贴截图"
        />
        <span className="field-hint">Agent 要执行的具体工作内容，描述越明确执行越准确；支持 Ctrl+V 粘贴参考截图</span>

        <span className="field-label" id="nt-priority-label">
          优先级
        </span>
        <div className="seg-group" role="radiogroup" aria-labelledby="nt-priority-label" data-testid="task-priority">
          <button type="button" role="radio" aria-checked={priority === ''} data-testid="task-priority-default" onClick={() => setPriority('')}>
            默认
          </button>
          {PRIORITIES.map((p) => (
            <button key={p} type="button" role="radio" aria-checked={priority === p} data-testid={`task-priority-${p}`} onClick={() => setPriority(p)}>
              {PRIORITY_LABELS[p]}
            </button>
          ))}
        </div>
        <span className="field-hint">任务紧急程度，影响处理顺序与便签标记；不选默认按「中」处理</span>

        <span className="field-label">图片附件</span>
        <span className="field-hint">随任务上传的参考图（截图/设计稿等），Agent 执行时可查看；支持 png/jpeg/webp/gif</span>
        {/* 相册添加格形态：缩略图格 + 虚线占位格同排换行；占位格常驻（点击选文件/Ctrl+V 粘贴），
            移除按钮浮于缩略图右上角 */}
        <div className="img-tiles" data-testid="task-image-strip">
          {images.map((im, idx) => (
            <span className="img-tile" key={`${im.id}-${idx}`} data-testid="task-image-item">
              {im.previewUrl ? <img src={im.previewUrl} alt={im.filename} /> : <span className="img-fallback">{im.filename}</span>}
              <button type="button" className="img-remove" aria-label={`移除 ${im.filename}`} data-testid="task-image-remove" onClick={() => removeImage(idx)}>
                <Icon name="x" />
              </button>
            </span>
          ))}
          <button
            type="button"
            className="img-add-tile"
            data-testid="task-image-pick"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="image-plus" size={20} />
            <span>{uploading ? '上传中…' : '上传图片'}</span>
            <span className="img-add-hint">点击或 Ctrl+V</span>
          </button>
          <input
            ref={fileInputRef}
            data-testid="task-image-input"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (files.length > 0) void uploadFiles(files);
            }}
          />
        </div>

        <label className="check-label" htmlFor="nt-autocommit">
          <input id="nt-autocommit" data-testid="task-autocommit" type="checkbox" checked={autoCommit} onChange={(e) => setAutoCommit(e.target.checked)} />
          自动提交推送
        </label>
        <span className="field-hint">勾选后 Agent 执行完成自动提交并推送代码变更；不勾选则仅回传 diff 不入库</span>

        <label htmlFor="nt-followup">{isFollowup ? '接续来源' : '参考接续任务'}</label>
        <input
          id="nt-followup"
          data-testid="task-followup"
          value={followupOf}
          disabled={isFollowup}
          onChange={(e) => setFollowupOf(e.target.value)}
          placeholder="来源任务编号，如 T-5"
        />
        <span className="field-hint">填写已有任务编号（如 T-5）建立接续关系：新任务将继承来源任务的上下文继续工作</span>

        {formError ? (
          <p role="alert" className="form-error">
            {formError}
          </p>
        ) : null}
        {serverError ? <p className="form-error server-error">{serverError}</p> : null}

        <div className="form-actions">
          <button type="button" onClick={onClose}>
            <Icon name="x" />
            取消
          </button>
          <button type="submit" data-testid="task-create-submit" disabled={busy}>
            {isFollowup ? <Icon name="git-branch" /> : <Icon name="plus" />}
            {isFollowup ? '创建接续' : '创建'}
          </button>
        </div>
      </form>
    </Modal>
    {pickerOpen && projectId !== '' ? (
      <SessionPickerModal projectId={Number(projectId)} onPick={handlePickedSession} onClose={() => setPickerOpen(false)} client={api} />
    ) : null}
    </>
  );
}
