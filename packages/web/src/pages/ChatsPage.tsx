import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react';
import { CHAT_IMAGE_MAX_PER_MSG, CHAT_TEXT_MAX, isTerminal } from '@taskrelay/shared';
import { AgentChatPanel } from '../components/AgentChatPanel';
import { ChatSessionChain } from '../components/ChatSessionChain';
import { Icon } from '../components/Icon';
import { ImageLightbox } from '../components/ImageLightbox';
import { Modal } from '../components/Modal';
import { NewTaskDialog, type FollowupSourceInfo } from '../components/NewTaskDialog';
import { Select } from '../components/Select';
import { Skeleton } from '../components/Skeleton';
import { ApiError } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { queryCacheGet, queryCacheSet } from '../cache/queryCache';
import { CHAT_STATUS_LABELS, chatErrorText } from '../constants';
import { formatRelativeTime } from '../format';
import { useChatImages } from '../hooks/useChatImages';
import { useIsMobile } from '../hooks/useIsMobile';
import { useOnlineAgents } from '../hooks/useOnlineAgents';
import { usePendingImagesLightbox } from '../hooks/usePendingImagesLightbox';
import { useAuth } from '../state/auth';
import { navigate } from '../router';
import type { ChatUnreadState } from '../state/chatUnread';
import type { ChatMessage, ChatSession, ChatSessionListItem, ChatSessionResponse, Project } from '../api/types';

export interface ChatsPageProps {
  /** 侧栏中部项目过滤（T-39）：非 null → 仅显示该项目会话（客户端投影） */
  selectedProjectId?: number | null;
  /** 项目过滤选择回调（移动端顶栏原生 select 用；PC 由侧栏持有） */
  onSelectProject?: (id: number | null) => void;
  /** 路由注入选中会话（#/chats/:id，App 传入）：移动端进全屏详情、桌面左列选中；
   *  与列表点击互为同源（点击同步写 URL，路由变化回写本地选中）——URL 可分享/深链直达 */
  sessionId?: number | null;
  /** 路由注入新建会话意图（#/chats?new[=<projectId>]，App 传入）：打开「新建会话」表单并
   *  预选该项目（null = 预选默认；undefined = 无意图不动）。移动端新建任务对话框「聊一聊」跳入 */
  newSessionProjectId?: number | null;
  /** 会话未读单源（T-126）：App 注入 useChatUnread 状态——列表卡片与侧边栏徽标共享同一份
   *  会话数据，消除双态（已读后徽标即时清零、退出会话不回显旧值；他端读帧同步清零）。
   *  缺省（独立渲染/测试直连）回落页内自取列表 + 10s 轻轮询 */
  chatUnread?: ChatUnreadState | null;
}

/** 会话列表轻轮询间隔（状态/预览同步——他端建任务关会话、Agent 回复后预览更新；
 *  T-126 起单源模式下兼作单源数据的兜底校准） */
const LIST_POLL_MS = 10_000;
/** 搜索防抖毫秒（与选择已有会话弹窗同一手感） */
const SEARCH_DEBOUNCE_MS = 300;

/** chatUnread 缺省空源（单源判定用稳定引用，防 props 对象每渲染换身份抖动轮询依赖） */
const NO_CHAT_UNREAD: ChatUnreadState = {
  sessions: null,
  totalUnread: 0,
  toasts: [],
  dismissToast: () => undefined,
  refresh: () => undefined,
};

/**
 * 会话中心（T-63）：按项目浏览全部聊一聊会话。会话三态（T-β 全生命周期）：
 *  active=进行中——未绑定任务时永活可「转为任务」（一步直达，不必先结束；busy 回合
 *  Hub 409 turn_in_progress）；绑定非终态任务后成为该任务的伴随频道，可继续聊补充需求，
 *  但「结束会话」禁用（Hub 409 chat_session_bound）、「转为任务」也被 Hub 拒（occupied）。
 *  converted=已转化——绑定任务 done/failed 后归档，但输入解禁：直接发首条消息即复活续聊
 *  （T-94，首条走复活端点原子 converted→active+落首条+派发 Agent，续聊走普通通道；复活≠绑定）
 *  + 接续链条 + 「接续任务」入口（T-80 接续继承：对话框默认复用本会话——首条消息原子复活
 *  converted→active 并绑定接续任务，沟通记录全量继承；closed/被占用等降级场景由对话框徽章提示）。
 *  closed=已结束——人工显式弃置，只读无转化入口（不复活）。
 * 新建会话：页头「新建会话」→ 项目 + 主题表单 → 建会话并以主题作为第一条用户消息发出，
 * 随即打开新会话（首句被拒如表单错误指引保留，重试只补发不重复建会话）。
 * 布局：左列会话列表（active 优先 + 时间倒序），右列选中会话面板（复用 AgentChatPanel，
 * key=session.id 切换重挂载）+ 操作行（按三态分派，见 render 局部）。
 */
export function ChatsPage({ selectedProjectId = null, onSelectProject, sessionId = null, newSessionProjectId, chatUnread }: ChatsPageProps): ReactElement {
  const { client } = useAuth();
  const isMobile = useIsMobile();
  // T-126 单源模式判定（boolean 依赖稳定；refresh 为 useCallback 恒稳身份）
  const shared = chatUnread ?? NO_CHAT_UNREAD;
  const hasShared = chatUnread !== null && chatUnread !== undefined;
  const sharedRefresh = shared.refresh;
  // T-117 查询缓存：无检索词全量列表以 'chat:sessions' 为键种子化——二次进入立即渲染
  // 旧列表（10s 轮询/重取后台静默更新）；搜索结果为瞬态不缓存（重进时 searchQ 复位 ''，
  // 种子键恒为全量列表，语义一致）
  const [sessions, setSessions] = useState<ChatSessionListItem[] | null>(() => queryCacheGet(cacheKeys.chatSessions) ?? null);
  /** 搜索结果行（T-126 单源模式瞬态：仅检索词非空时自取持有，不入单源/不缓存） */
  const [searchRows, setSearchRows] = useState<ChatSessionListItem[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** 搜索框（T-81）：search=输入原值（受控），searchQ=防抖后实际检索词（300ms）；
   *  检索词非空时列表请求携 q（主题 ∪ 消息正文，服务端检索），清空恢复原列表 */
  const [search, setSearch] = useState('');
  const [searchQ, setSearchQ] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  /** 选中会话完整行（面板 props 需要 ChatSession；GET :id 取） */
  const [selected, setSelected] = useState<ChatSession | null>(null);
  const [ending, setEnding] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  /** 操作/选择动作守卫：卸载后不再回写 state */
  const aliveRef = useRef(true);
  useEffect(
    () => () => {
      aliveRef.current = false;
    },
    [],
  );

  /** 项目列表（与会话列表源解耦：侧栏过滤名/新建表单项目选择依赖） */
  const loadProjects = useCallback(() => {
    client
      .listProjects()
      .then((p) => {
        if (aliveRef.current) setProjects(p);
      })
      .catch(() => undefined);
  }, [client]);

  /** 搜索结果行（检索词非空才自取；清空复位 null——单源模式搜索态专用瞬态） */
  const loadSearch = useCallback(() => {
    if (searchQ === '') {
      setSearchRows(null);
      return;
    }
    client
      .listChatSessions(undefined, undefined, searchQ)
      .then((rows) => {
        if (aliveRef.current) setSearchRows(rows);
      })
      .catch(() => undefined);
  }, [client, searchQ]);

  /** 回落路径（未注入 chatUnread 的独立渲染/测试直连）：全量列表（含检索词）+ 项目一次取 */
  const loadLegacy = useCallback(() => {
    Promise.all([client.listChatSessions(undefined, undefined, searchQ === '' ? undefined : searchQ), client.listProjects()])
      .then(([s, p]) => {
        if (!aliveRef.current) return;
        // 仅无检索词的全量列表写缓存（T-117：搜索结果瞬态，不污染重进种子键）
        if (searchQ === '') queryCacheSet(cacheKeys.chatSessions, s);
        setSessions(s);
        setProjects(p);
        setError(null);
      })
      .catch((err: unknown) => {
        if (aliveRef.current) setError(err instanceof ApiError ? chatErrorText(err.code) : 'load_failed');
      });
  }, [client, searchQ]);

  /** 列表刷新入口：单源模式 → 单源 refresh（侧栏+列表同份数据）+ 项目 + 搜索行；
   *  回落模式 → 全量自取照旧。10s 轻轮询调本入口作兜底校准（T-126） */
  const refreshList = useCallback((): void => {
    if (hasShared) {
      sharedRefresh();
      loadProjects();
      loadSearch();
    } else {
      loadLegacy();
    }
  }, [hasShared, sharedRefresh, loadProjects, loadSearch, loadLegacy]);

  // 搜索防抖 300ms（与选择已有会话弹窗同手感）：输入停顿才发起检索；清空立即恢复
  useEffect(() => {
    const t = setTimeout(() => setSearchQ(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    refreshList();
    const timer = setInterval(refreshList, LIST_POLL_MS);
    return () => clearInterval(timer);
  }, [refreshList]);

  /** 路由注入选中（#/chats/:id ↔ 列表点击双向同源）：hash 变化回写本地选中，
   *  点击侧同步写 URL（见 openSession/closeSession）——直连渲染（无路由壳）时本地态独立生效 */
  useEffect(() => {
    setSelectedId(sessionId);
  }, [sessionId]);

  /** 选中会话：GET 详情（面板需要完整 ChatSession；列表项不含 session_id）。
   *  T-117 缓存种子：切换会话立即呈现缓存会话行（消息流由面板按同键自种子），后台静默
   *  重取就地更新；重取失败保留旧数据（SWR），仅首次无缓存失败才回落空 */
  useEffect(() => {
    if (selectedId === null) {
      setSelected(null);
      return;
    }
    let cancelled = false;
    const key = cacheKeys.chatSession(selectedId);
    const cached = queryCacheGet<ChatSessionResponse>(key);
    if (cached !== undefined) setSelected(cached.session);
    client
      .getChatSession(selectedId)
      .then((res) => {
        queryCacheSet(key, res);
        if (!cancelled && aliveRef.current) setSelected(res.session);
      })
      .catch(() => {
        if (!cancelled && aliveRef.current && cached === undefined) setSelected(null);
      });
    return () => {
      cancelled = true;
    };
  }, [client, selectedId]);

  const projectName = (projectId: number): string => projects.find((p) => p.id === projectId)?.name ?? `project#${projectId}`;

  /** 选中/取消选中会话：本地态与 URL（#/chats[:id]）同步写——返回键、‹、分享链接一致可达 */
  const openSession = (id: number): void => {
    setSelectedId(id);
    navigate(`#/chats/${id}`);
  };
  const closeSession = (): void => {
    setSelectedId(null);
    navigate('#/chats');
  };

  /** 显式结束（DELETE 幂等关会话）：closed 后刷新列表 + 面板转只读。
   *  伴随期（active 且绑定非终态任务）按钮已禁用，服务端仍会 409 chat_session_bound（错误文案经 chatErrorText 覆盖） */
  const handleEnd = async (): Promise<void> => {
    if (selectedId === null || ending) return;
    setEnding(true);
    try {
      await client.deleteChatSession(selectedId);
      setSelected((prev) => (prev ? { ...prev, status: 'closed' } : prev));
      refreshList();
    } catch (err) {
      setError(err instanceof ApiError ? chatErrorText(err.code) : 'request_failed');
    } finally {
      setEnding(false);
    }
  };

  /** converted 会话直接发消息即复活（T-94）：面板复活态首条消息经此走复活端点
   *  （converted→active+落首条+派发 Agent 原子完成）→ 回写 active 会话：详情栏徽章与操作行
   *  平滑转 active 形态、列表轮询同步徽章；续聊走普通消息通道（面板自动退出复活态）。
   *  复活≠绑定：想绑定任务仍走「接续任务」入口；closed 不传本回调（只读不复活） */
  const handleReviveSend = async (content: string, imageIds?: number[]): Promise<ChatMessage | undefined> => {
    if (selected === null) return;
    const res = await client.reviveChatSession(selected.id, content, imageIds);
    setSelected(res.session);
    refreshList();
    // T-133 双保险（web 层）：回传落库首条消息行 → 面板复活分支本地追加，气泡即显
    // （会话中心页与接续对话框同源缺口；同 id 与 chat.event 帧/轮询幂等去重）
    return res.message;
  };

  /** 重取选中会话完整行（T-92）：建任务对话框关闭后同步服务端已存摘要——对话框内生成的
   *  总结回写面板只读卡（不重选会话也可见；取消创建不丢已生成摘要的展示）。
   *  T-117：成功响应同步写查询缓存（重进/切换会话种子化数据保持最新） */
  const refreshSelected = useCallback((): void => {
    if (selectedId === null) return;
    client
      .getChatSession(selectedId)
      .then((res) => {
        queryCacheSet(cacheKeys.chatSession(selectedId), res);
        if (aliveRef.current) setSelected(res.session);
      })
      .catch(() => undefined);
  }, [client, selectedId]);

  /** 建任务成功（active 一步转任务）：会话保持 active 成为新任务的伴随频道（T-β）→
   *  刷新列表 + 本地绑定引用更新为新任务（pending），面板仍可继续沟通补充需求 */
  const handleCreated = (publicId: string): void => {
    setCreateOpen(false);
    setSelected((prev) => (prev ? { ...prev, task: { public_id: publicId, status: 'pending' } } : prev));
    refreshSelected();
    refreshList();
  };

  /* ---------- 接续任务（converted 会话：「接续任务」入口） ---------- */

  const [followupOpen, setFollowupOpen] = useState(false);
  const [followupSource, setFollowupSource] = useState<FollowupSourceInfo | undefined>(undefined);
  const [followupLoading, setFollowupLoading] = useState(false);

  /** 接续任务：先取绑定任务详情（loading 态防连点）→ 打开接续对话框（followupSource 描述
   *  预填源任务上下文 + 携本会话 id——T-80 接续继承：对话框按会话现状分派继承复活（converted
   *  → 首条消息原子复活并绑定，沟通记录全量继承）/ 降级新建（closed/被占用，徽章提示原因）） */
  const handleFollowup = async (): Promise<void> => {
    const ref = selected?.task;
    if (selected === null || ref == null || followupLoading || followupOpen) return;
    setFollowupLoading(true);
    setError(null);
    try {
      const t = await client.getTask(ref.public_id);
      setFollowupSource({
        publicId: t.task.public_id,
        title: t.task.title,
        description: t.task.description,
        projectId: selected.project_id,
        chatSessionId: selected.id,
      });
      setFollowupOpen(true);
    } catch (err) {
      setError(err instanceof ApiError ? chatErrorText(err.code) : 'request_failed');
    } finally {
      setFollowupLoading(false);
    }
  };

  /* ---------- 新建会话（主题 + 图片作为第一条消息，原子建会话） ---------- */

  const [newOpen, setNewOpen] = useState(false);
  const [newProjectId, setNewProjectId] = useState('');
  const [newTopic, setNewTopic] = useState('');
  const [creating, setCreating] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);
  // T-135 指定派发 Agent：多在线显示选择器（'' = 系统自选）；单在线自动绑定隐藏选择器；零在线隐藏
  const { agents: onlineAgents, loaded: agentsLoaded } = useOnlineAgents(client, newProjectId);
  const [newAgentId, setNewAgentId] = useState('');
  useEffect(() => {
    if (!agentsLoaded) return;
    if (onlineAgents.length === 1) {
      setNewAgentId(String(onlineAgents[0].id));
    } else if (newAgentId !== '' && !onlineAgents.some((a) => a.id === Number(newAgentId))) {
      setNewAgentId('');
    }
  }, [agentsLoaded, onlineAgents, newAgentId]);
  /** 图文首条消息（T-84）：选图/Ctrl+V 粘贴上传管线复用 useChatImages（与聊天面板同源防漂移）；
   *  错误码转人话汇入 newError 单一错误条；提交/粘贴期间不可再收图 */
  const newImages = useChatImages({
    client,
    onError: (code) => setNewError(code === null ? null : chatErrorText(code)),
    blocked: () => creating,
  });
  const newImageInputRef = useRef<HTMLInputElement>(null);
  // 待发送缩略图点击放大（T-87）：与聊天面板输入区共用 hook（防漂移）
  const newLightbox = usePendingImagesLightbox(newImages);

  /** 打开新建表单：项目预选当前过滤（缺省首个项目），主题与图片队列清空 */
  const openNewForm = (): void => {
    setNewProjectId(selectedProjectId !== null ? String(selectedProjectId) : projects.length > 0 ? String(projects[0].id) : '');
    setNewTopic('');
    setNewAgentId('');
    setNewError(null);
    newImages.clearAll();
    newLightbox.close();
    setNewOpen(true);
  };

  /** 路由注入新建意图（#/chats?new[=<projectId>]，移动端对话框「聊一聊」跳入）：打开新建
   *  表单并预选指定项目（无值/项目不存在 → 默认预选）。projects 异步加载 → 等就绪再开表单；
   *  handledRef 去重防列表轮询刷新重开（同一意图只消费一次） */
  const handledNewRef = useRef<string | null>(null);
  useEffect(() => {
    if (newSessionProjectId === undefined || projects.length === 0) return;
    const key = String(newSessionProjectId);
    if (handledNewRef.current === key) return;
    handledNewRef.current = key;
    const known = newSessionProjectId !== null && projects.some((p) => p.id === newSessionProjectId);
    setNewProjectId(known ? String(newSessionProjectId) : selectedProjectId !== null ? String(selectedProjectId) : String(projects[0].id));
    setNewTopic('');
    setNewAgentId('');
    setNewError(null);
    newImages.clearAll();
    setNewOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newSessionProjectId, projects, selectedProjectId]);

  const closeNewForm = (): void => {
    newImages.clearAll();
    newLightbox.close();
    setNewOpen(false);
  };

  /** 提交：图文首条消息原子建会话（createChatSessionWithMessage——建会话+落首条+派发
   *  单事务完成，任一步失败零孤儿）→ 刷新列表并打开新会话。失败（409 no_agent_online 等）
   *  → 表单保留主题与图片队列、错误指引可重试（重试原样重发，无遗留会话可重复利用）。 */
  const submitNew = async (): Promise<void> => {
    if (creating || newImages.uploading) return;
    const topic = newTopic.trim();
    const imageIds = newImages.pendingIds();
    if (!newProjectId || Number.isNaN(Number(newProjectId))) {
      setNewError('请选择项目（沟通在项目仓库内进行）');
      return;
    }
    if (!topic) {
      setNewError('请填写会话主题（将作为第一条消息发给 Agent）');
      return;
    }
    setCreating(true);
    setNewError(null);
    try {
      const res = await client.createChatSessionWithMessage(Number(newProjectId), topic, {
        ...(imageIds.length > 0 ? { imageIds } : {}),
        // T-135 指定派发 Agent（离线回退任一在线并更新绑定）；缺省 = 系统自选
        ...(newAgentId !== '' ? { agentId: Number(newAgentId) } : {}),
      });
      newImages.clearAll();
      setNewOpen(false);
      refreshList();
      openSession(res.session.id);
    } catch (err) {
      setNewError(err instanceof ApiError ? chatErrorText(err.code) : '创建失败，请重试');
    } finally {
      setCreating(false);
    }
  };

  const onNewSubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    void submitNew();
  };

  /** Enter 提交 / Shift+Enter 换行（与聊天面板输入框一致的手感） */
  const onNewTopicKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitNew();
    }
  };

  const onNewProjectChange = (value: string): void => {
    setNewProjectId(value);
  };

  /** 列表渲染源（T-126 单源统一）：单源模式无检索词 → 单源 sessions（与侧边栏徽标同份数据）；
   *  单源模式检索态 → 搜索行瞬态；回落模式 → 页内自取列表照旧 */
  const listRows = !hasShared ? sessions : searchQ === '' ? shared.sessions : searchRows;
  const visible = (listRows ?? []).filter((s) => selectedProjectId === null || s.project_id === selectedProjectId);

  // 会话三态派生（T-β）：boundTask=选中会话的绑定任务引用（无绑定 null，旧 hub 缺省容错）；
  //  accompanyTask=伴随中（active + 非终态绑定）→ 操作行「结束会话」禁用 + 伴随任务链接；
  //  converted（绑定任务已终态归档）→ 只读 + 绑定任务链接 + 「接续任务」；closed → 只读无操作。
  //  接续链条（T-80）：task_chain=历史绑定任务按 followup_of 串接（链尾=当前绑定）；≥2 渲染
  //  链条（当前高亮/历史可点，ChatSessionChain），单绑定沿用原单任务链接
  // 已存摘要 → 只读创建信息卡（T-104）：面板自解析摘要记录行按时间线落位渲染（多卡共存）；
  // 会话中心不传 onRegenerateSummary → 全只读（重新生成/回填保留在建任务对话框，入口不重复）
  const boundTask = selected?.task ?? null;
  const accompanyTask =
    selected !== null && selected.status === 'active' && boundTask !== null && !isTerminal(boundTask.status) ? boundTask : null;
  const taskChain = selected?.task_chain ?? (selected?.task ? [selected.task] : []);
  const chainEl = <ChatSessionChain chain={taskChain} currentPublicId={boundTask?.public_id ?? null} />;

  // 移动端全屏对话打开期间锁定背景滚动：浮层 fixed 但 DOM 挂在页面树内，
  // 浮层非滚动区的手势会沿滚动链穿透到 .mobile-main（用户反馈：列表滑到对话后面）
  useEffect(() => {
    if (!isMobile || selectedId === null) return;
    const main = document.querySelector('.mobile-main') as HTMLElement | null;
    if (!main) return;
    const prev = main.style.overflow;
    main.style.overflow = 'hidden';
    return () => {
      main.style.overflow = prev;
    };
  }, [isMobile, selectedId]);

  /** 搜索命中行（T-81）：检索词非空且服务端返回 match 时渲染——内容命中显「命中：…片段」
   *  （用户看得见为什么这条被搜出来），主题命中显「主题命中」标识（主题本身已在行内） */
  const matchLine = (s: ChatSessionListItem): ReactElement | null => {
    if (searchQ === '' || !s.match) return null;
    if (s.match.kind === 'content') {
      return (
        <span className="chats-item-match" data-testid={`chats-match-${s.id}`}>
          命中：{s.match.snippet ?? ''}
        </span>
      );
    }
    return (
      <span className="chats-item-match hint" data-testid={`chats-match-${s.id}`}>
        主题命中
      </span>
    );
  };

  /** 卡片首行主题（T-115）：hub topic 聚合（summary.title 优先，回退首条用户消息）；
   *  旧 hub 无 topic 字段 → 回退 preview/summary.title；空会话 → 占位文案 */
  const topicLineOf = (s: ChatSessionListItem): string => s.topic ?? s.preview ?? (s.summary ? s.summary.title : null) ?? '（暂无消息）';

  /** 卡片未读数（T-115/T-126）：单源模式下 unread_count 即服务端真值（乐观清零/读帧实时收敛，
   *  退出会话不回显旧值）；正打开会话的本地投影仅作上报往返窗口的即时反馈兜底 */
  const unreadOf = (s: ChatSessionListItem): number => (s.id === selectedId ? 0 : (s.unread_count ?? 0));

  /** 卡片任务号互跳（T-115）：绑定任务引用（converted 归档/active 伴随）→ T-<n> 链接。
   *  卡片本体是 button（HTML 不允许嵌套 button/a 交互元素）→ span role=link 承载，
   *  点击 stopPropagation 不触发打开会话；Enter 激活保持键盘可达 */
  const taskLink = (s: ChatSessionListItem): ReactElement | null => {
    const ref = s.task;
    if (!ref) return null;
    return (
      <span
        role="link"
        tabIndex={0}
        className="chats-item-task"
        data-testid={`chats-item-task-${s.id}`}
        title={`跳转到${!isTerminal(ref.status) ? '伴随' : ''}任务 ${ref.public_id}`}
        onClick={(e) => {
          e.stopPropagation();
          navigate(`#/task/${ref.public_id}`);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.stopPropagation();
            navigate(`#/task/${ref.public_id}`);
          }
        }}
      >
        {ref.public_id}
      </span>
    );
  };

  /** 未读角标（T-115）：红底白字计数（>99 折叠），无未读不渲染 */
  const unreadBadge = (s: ChatSessionListItem): ReactElement | null => {
    const unread = unreadOf(s);
    if (unread <= 0) return null;
    return (
      <span className="chats-item-unread" data-testid={`chats-item-unread-${s.id}`} aria-label={`${unread} 条未读回复`}>
        {unread > 99 ? '99+' : unread}
      </span>
    );
  };

  /** 会话列表项（T-135 紧凑三行，PC/移动同构）：首行=主题+未读角标（右上）；
   *  次行=「项目 Name · Agent Name」+状态徽章+任务号+meta 右对齐（消息数·相对时间）；
   *  三行=预览一行灰色纯文本（hub 已净化 markdown）。存量会话 agent 为 NULL 不显示 agent 段。
   *  搜索时追加命中片段行（T-81 形态不变） */
  const sessionItems = visible.map((s) => (
    <li key={s.id}>
      <button
        type="button"
        className={s.id === selectedId ? 'chats-item active' : 'chats-item'}
        data-testid={`chats-item-${s.id}`}
        aria-pressed={s.id === selectedId}
        onClick={() => openSession(s.id)}
      >
        <span className="chats-item-top">
          <span className="chats-item-topic" data-testid={`chats-item-topic-${s.id}`}>
            {topicLineOf(s)}
          </span>
          {unreadBadge(s)}
        </span>
        <span className="chats-item-sub">
          <span className="chats-item-names" data-testid={`chats-item-names-${s.id}`}>
            {projectName(s.project_id)}
            {s.agent_name ? ` · ${s.agent_name}` : ''}
          </span>
          <span className={`chat-status-badge ${s.status}`} data-testid={`chats-status-${s.id}`}>
            {CHAT_STATUS_LABELS[s.status] ?? s.status}
          </span>
          {taskLink(s)}
          {/* 无消息时主题行已示「（暂无消息）」，meta 不再重复「0 条消息」（T-69 精简形态不变） */}
          <span className="chats-item-meta hint" data-testid={`chats-item-meta-${s.id}`}>
            {s.message_count > 0 ? `${s.message_count} 条消息 · ` : ''}
            {formatRelativeTime(s.updated_at)}
          </span>
        </span>
        {s.preview !== null ? <span className="chats-item-preview">{s.preview}</span> : null}
        {matchLine(s)}
      </button>
    </li>
  ));

  return (
    <div className="chats-page page" data-testid="chats-page">
      <header className="board-header">
        <h1>会话</h1>
        <span className="chats-header-actions">
          {/* 关键字搜索（T-81，桌面端）：主题 ∪ 聊天内容检索，作用于当前项目筛选范围；
              移动端维持现状（出本次范围） */}
          {!isMobile ? (
            <span className="chats-search" data-testid="chats-search-box">
              <Icon name="search" size={14} />
              <input
                data-testid="chats-search"
                aria-label="搜索会话"
                value={search}
                placeholder="搜主题或聊天内容…"
                maxLength={100}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search !== '' ? (
                <button type="button" className="chats-search-clear" aria-label="清空搜索" data-testid="chats-search-clear" onClick={() => setSearch('')}>
                  <Icon name="x" size={12} />
                </button>
              ) : null}
            </span>
          ) : null}
          <button type="button" data-testid="chats-new" disabled={projects.length === 0} onClick={openNewForm}>
            <Icon name="plus" />
            新建会话
          </button>
          {isMobile ? (
            <select
              className="m-project-select"
              data-testid="chats-project-select"
              aria-label="项目筛选"
              value={selectedProjectId ?? ''}
              onChange={(e) => onSelectProject?.(e.target.value === '' ? null : Number(e.target.value))}
            >
              <option value="">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : (
            <>
              {selectedProjectId !== null ? (
                <span className="hint board-filter-chip" data-testid="chats-project-filter">
                  项目：{projectName(selectedProjectId)}
                </span>
              ) : null}
              {sessions !== null ? (
                <span className="hint" data-testid="chats-count">
                  {visible.filter((s) => s.status === 'active').length} 个进行中 · {visible.length} 个会话
                </span>
              ) : null}
            </>
          )}
        </span>
        {/* 页面级模块说明（T-63；T-69 移动端不再展示）；T-123 收进标题栏横条固定不随内容滚走 */}
        {isMobile ? null : (
          <p className="page-desc" data-testid="chats-page-desc">
            需求沟通会话中心：点「新建会话」选项目、填主题（主题作为第一条消息开启沟通，可附截图）、开始沟通；进行中的会话可随时回来继续聊（关闭新建任务对话框不会丢失），也可直接「转为任务」——转出后成为该任务的伴随频道，任务存续期间可继续沟通补充需求；随任务完成归档的会话（已转化）直接发消息即复活续聊、也可接续新任务；已结束的会话只读留档。
          </p>
        )}
      </header>
      <div className="page-body">
      {error ? (
        <p role="alert" data-testid="chats-error" className="form-error">
          操作失败：{error}
        </p>
      ) : null}

      {listRows === null ? (
        /* 首次进入无缓存/单源未就绪：骨架屏占位（T-117 缓存命中或单源已加载直接走列表渲染） */
        <Skeleton testId="chats-skeleton" rows={5} />
      ) : visible.length === 0 && !selected ? (
        searchQ !== '' ? (
          <p className="empty" data-testid="chats-search-empty">
            无匹配会话——试试其他关键字（搜索范围为当前项目筛选下的会话主题与聊天内容）
          </p>
        ) : (
          <p className="empty">暂无会话——点「新建会话」输入主题直接开聊，或在新建任务对话框点「聊一聊」</p>
        )
      ) : isMobile ? (
        selected ? (
          /* 移动端全屏对话（设计稿⑤）：返回头（状态徽章 + 三态动作分派）+ 面板吃满；‹ 返回列表 */
          <div className="chats-mobile-detail" data-testid="chats-mobile-detail">
            <header className="chats-mobile-head">
              <button
                type="button"
                className="chats-mobile-back"
                data-testid="chats-mobile-back"
                aria-label="返回会话列表"
                onClick={closeSession}
              >
                <Icon name="chevron-down" />
              </button>
              <span className="chats-mobile-title">{projectName(selected.project_id)}</span>
              <span className={`chat-status-badge ${selected.status}`}>
                {CHAT_STATUS_LABELS[selected.status] ?? selected.status}
              </span>
              <span className="chats-detail-actions">
                {/* 接续链条（T-80/T-127）：task_chain ≥2 恒可见——提出状态分支之外（此前仅
                    converted / active-伴随分支渲染，会话被复活为 active + 绑定任务终态后走
                    「转为任务」分支链条整条消失）；状态按钮照旧 */}
                {taskChain.length >= 2 ? chainEl : null}
                {selected.status === 'active' ? (
                  accompanyTask ? (
                    /* 伴随中：链条 <2 代时沿用伴随任务链接（「结束」被任务存续期锁定——Hub 409 chat_session_bound） */
                    taskChain.length >= 2 ? null : (
                      <button
                        type="button"
                        className="meta-link"
                        data-testid="chats-accompany-task"
                        title={`查看伴随任务 ${accompanyTask.public_id}（会话为该任务的伴随频道）`}
                        onClick={() => navigate(`#/task/${accompanyTask.public_id}`)}
                      >
                        伴随 {accompanyTask.public_id}
                      </button>
                    )
                  ) : (
                    <>
                      <button type="button" data-testid="chats-to-task" onClick={() => setCreateOpen(true)}>
                        <Icon name="git-branch" />
                        转为任务
                      </button>
                      <button type="button" data-testid="chats-end" disabled={ending} onClick={() => void handleEnd()}>
                        {ending ? '结束中…' : '结束'}
                      </button>
                    </>
                  )
                ) : selected.status === 'converted' ? (
                  <>
                    <button type="button" data-testid="chats-followup" disabled={followupLoading} onClick={() => void handleFollowup()}>
                      <Icon name="git-branch" />
                      {followupLoading ? '取源任务中…' : '接续任务'}
                    </button>
                  </>
                ) : null /* closed 只读：无操作按钮 */}
              </span>
            </header>
            <AgentChatPanel
              key={selected.id}
              session={selected}
              client={client}
              pollIntervalMs={2_000}
              reviveOnFirstSend={selected.status === 'converted'}
              onFirstSend={handleReviveSend}
            />
          </div>
        ) : (
          <ul className="chats-list m-full" data-testid="chats-list">
            {sessionItems}
          </ul>
        )
      ) : (
        <div className="chats-layout">
          <ul className="chats-list" data-testid="chats-list">{sessionItems}</ul>

          <div className="chats-detail" data-testid="chats-detail">
            {selected ? (
              <>
                <div className="chats-detail-bar">
                  <span className={`chat-status-badge ${selected.status}`}>
                    {CHAT_STATUS_LABELS[selected.status] ?? selected.status}
                  </span>
                  <span className="hint">
                    {projectName(selected.project_id)} · {formatRelativeTime(selected.updated_at)}
                  </span>
                  {/* converted 复活指引（T-94）：输入已解禁，首条消息经复活端点续聊 */}
                  {selected.status === 'converted' ? (
                    <span className="hint" data-testid="chats-revive-hint">
                      发送消息直接复活会话续聊（复活≠绑定，绑定任务走「接续任务」）
                    </span>
                  ) : null}
                  <span className="chats-detail-actions">
                    {/* 接续链条（T-80/T-127）：task_chain ≥2 恒可见——提出状态分支之外（此前仅
                        converted / active-伴随分支渲染，会话被复活为 active + 绑定任务终态后走
                        「转为任务」分支链条整条消失）；状态按钮照旧 */}
                    {taskChain.length >= 2 ? chainEl : null}
                    {selected.status === 'active' ? (
                      accompanyTask ? (
                        /* 伴随中：链条 <2 代时沿用伴随任务链接 +「结束会话」禁用
                           （任务存续期锁定；Hub 409 chat_session_bound） */
                        <>
                          {taskChain.length >= 2 ? null : (
                            <button
                              type="button"
                              className="meta-link"
                              data-testid="chats-accompany-task"
                              title={`查看伴随任务 ${accompanyTask.public_id}（会话为该任务的伴随频道）`}
                              onClick={() => navigate(`#/task/${accompanyTask.public_id}`)}
                            >
                              伴随 {accompanyTask.public_id}
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid="chats-end"
                            disabled
                            title="会话正随任务执行（伴随频道），请先处理任务再结束会话"
                          >
                            <Icon name="check" />
                            结束会话
                          </button>
                        </>
                      ) : (
                        /* 未绑定（或绑定已终态）：转为任务 + 结束会话均可用（active 一步转任务） */
                        <>
                          <button type="button" data-testid="chats-to-task" onClick={() => setCreateOpen(true)}>
                            <Icon name="git-branch" />
                            转为任务
                          </button>
                          <button type="button" data-testid="chats-end" disabled={ending} onClick={() => void handleEnd()}>
                            <Icon name="check" />
                            {ending ? '结束中…' : '结束会话'}
                          </button>
                        </>
                      )
                    ) : selected.status === 'converted' ? (
                      /* 已转化：链条 <2 代时沿用绑定任务链接 + 接续入口（只读） */
                      <>
                        {taskChain.length >= 2 ? null : boundTask ? (
                          <button
                            type="button"
                            className="meta-link"
                            data-testid="chats-bound-task"
                            title={`跳转到绑定任务 ${boundTask.public_id}（本会话随其终态归档）`}
                            onClick={() => navigate(`#/task/${boundTask.public_id}`)}
                          >
                            {boundTask.public_id}
                          </button>
                        ) : null}
                        <button type="button" data-testid="chats-followup" disabled={followupLoading} onClick={() => void handleFollowup()}>
                          <Icon name="git-branch" />
                          {followupLoading ? '取源任务中…' : '接续任务'}
                        </button>
                      </>
                    ) : null /* closed 只读：无操作按钮 */}
                  </span>
                </div>
                <AgentChatPanel
                  key={selected.id}
                  session={selected}
                  client={client}
                  pollIntervalMs={2_000}
                  onClose={closeSession}
                  reviveOnFirstSend={selected.status === 'converted'}
                  onFirstSend={handleReviveSend}
                />
              </>
            ) : selectedId !== null ? (
              /* 选中会话已定但首访无缓存：骨架屏过渡（T-117；缓存命中时 selected 即刻种子化，
                 重进不闪「从左侧选择」空态提示） */
              <Skeleton testId="chats-detail-skeleton" rows={6} />
            ) : (
              <p className="hint chats-detail-empty">从左侧选择一个会话查看对话；进行中的会话可直接继续沟通或转为任务，已转化的会话可接续新任务。</p>
            )}
          </div>
        </div>
      )}

      {createOpen && selected ? (
        <NewTaskDialog
          projects={projects}
          initialChatSession={selected}
          defaultProjectId={selected.project_id}
          onClose={() => {
            setCreateOpen(false);
            refreshSelected();
          }}
          onCreated={handleCreated}
        />
      ) : null}

      {/* 接续任务（converted 会话）：源任务摘要通道（followupSource 描述预填），不绑定本会话 */}
      {followupOpen && followupSource ? (
        <NewTaskDialog
          projects={projects}
          client={client}
          followupSource={followupSource}
          onClose={() => setFollowupOpen(false)}
          onCreated={(newId) => {
            setFollowupOpen(false);
            navigate(`#/task/${newId}`);
          }}
        />
      ) : null}

      {newOpen ? (
        <Modal testId="chats-new-dialog" title="新建会话" onClose={closeNewForm}>
          <form onSubmit={onNewSubmit} data-testid="chats-new-form" noValidate>
            <label htmlFor="chats-new-project">项目</label>
            <Select
              selectId="chats-new-project"
              testId="chats-new-project"
              value={newProjectId}
              placeholder="选择项目…"
              disabled={creating}
              options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
              onChange={onNewProjectChange}
            />
            <span className="field-hint">沟通在该项目的仓库内进行，Agent 就地澄清需求</span>

            {/* T-135 指定派发 Agent：多在线显示选择器（含系统自选）；单在线自动绑定隐藏选择器；
                零在线/未就绪隐藏（= 系统自选语义）。指定离线时 hub 回退任一在线并更新绑定 */}
            {agentsLoaded && onlineAgents.length > 1 ? (
              <>
                <label htmlFor="chats-new-agent">在线 Agent</label>
                <Select
                  selectId="chats-new-agent"
                  testId="chats-new-agent-select"
                  value={newAgentId}
                  placeholder="系统自选…"
                  disabled={creating}
                  options={[{ value: '', label: '系统自选（任一在线 Agent 应答）' }, ...onlineAgents.map((a) => ({ value: String(a.id), label: a.name }))]}
                  onChange={setNewAgentId}
                />
                <span className="field-hint">会话优先派给指定 Agent；其离线时回退任一在线 Agent 并更新绑定</span>
              </>
            ) : agentsLoaded && onlineAgents.length === 1 ? (
              <span className="field-hint" data-testid="chats-new-agent-auto-hint">
                该项目仅一个在线 Agent，已自动绑定：{onlineAgents[0].name}
              </span>
            ) : null}

            <label htmlFor="chats-new-topic">会话主题（= 第一条消息）</label>
            <textarea
              id="chats-new-topic"
              data-testid="chats-new-topic"
              rows={3}
              maxLength={CHAT_TEXT_MAX}
              value={newTopic}
              placeholder="描述需求…（支持 Ctrl+V 粘贴截图）"
              disabled={creating}
              onChange={(e) => setNewTopic(e.target.value)}
              onKeyDown={onNewTopicKeyDown}
              onPaste={newImages.onPaste}
            />
            <span className="field-hint">主题将作为第一条消息发给 Agent，开启沟通（Enter 提交，Shift+Enter 换行）</span>

            {/* 图文首条消息（T-84）：缩略图格 + 添加格同排（复用聊天面板 .img-tiles 形态），
                预上传后随首条消息原子提交；上传中禁提交防漏图 */}
            <div className="img-tiles" data-testid="chats-new-pending-images">
              {newImages.pendingImages.map((im, i) => (
                <span key={im.id} className="img-tile">
                  {im.previewUrl ? (
                    /* 点击放大预览（T-87）：缩略图即按钮面，灯箱复用 ImageLightbox（.lightbox 样式族） */
                    <button
                      type="button"
                      className="img-tile-open"
                      aria-label={`预览 ${im.filename}`}
                      title="点击放大预览"
                      data-testid={`chats-new-pending-open-${i}`}
                      onClick={() => newLightbox.openAt(i)}
                    >
                      <img src={im.previewUrl} alt={im.filename} />
                    </button>
                  ) : (
                    <span className="img-fallback">{im.filename}</span>
                  )}
                  <button
                    type="button"
                    className="img-remove"
                    aria-label={`移除 ${im.filename}`}
                    data-testid={`chats-new-pending-remove-${i}`}
                    onClick={() => newLightbox.removeAt(i)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                </span>
              ))}
              <button
                type="button"
                className="img-add-tile"
                data-testid="chats-new-image-pick"
                disabled={creating || newImages.uploading || newImages.pendingImages.length >= CHAT_IMAGE_MAX_PER_MSG}
                aria-label="添加图片"
                title={`添加图片或 Ctrl+V 粘贴截图（≤${CHAT_IMAGE_MAX_PER_MSG} 张、单张 ≤5MB）`}
                onClick={() => newImageInputRef.current?.click()}
              >
                <Icon name={newImages.uploading ? 'clock' : 'image-plus'} size={20} />
                <span>{newImages.uploading ? '上传中…' : '添加图片'}</span>
                <span className="img-add-hint">点击或 Ctrl+V</span>
              </button>
              <input
                ref={newImageInputRef}
                data-testid="chats-new-image-input"
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={newImages.onFilePicked}
              />
            </div>
            <span className="field-hint" data-testid="chats-new-image-hint">
              图片 ≤{CHAT_IMAGE_MAX_PER_MSG} 张/条 · 单张 ≤5MB · 仅图片类型 · 预上传后随首条消息提交
            </span>

            {newError ? (
              <p role="alert" className="form-error" data-testid="chats-new-error">
                {newError}
              </p>
            ) : null}

            <div className="form-actions">
              <button type="button" onClick={closeNewForm} disabled={creating}>
                取消
              </button>
              <button type="submit" data-testid="chats-new-submit" disabled={creating || newImages.uploading || !newProjectId}>
                {newImages.uploading ? '图片上传中…' : creating ? '创建中…' : '开始沟通'}
              </button>
            </div>
          </form>
          {/* 待发送图片灯箱（T-87）：发送前缩略图点击放大，只读预览（移除仍走图格 × 按钮）；
              fixed 定位 z-index 高于 Modal，覆盖表单弹窗 */}
          {newLightbox.index !== null && newLightbox.images[newLightbox.index] ? (
            <ImageLightbox
              images={newLightbox.images}
              index={newLightbox.index}
              onIndexChange={newLightbox.moveTo}
              onClose={newLightbox.close}
              testId="chats-new-pending-lightbox"
              label="待发送图片预览"
            />
          ) : null}
        </Modal>
      ) : null}
      </div>
    </div>
  );
}
