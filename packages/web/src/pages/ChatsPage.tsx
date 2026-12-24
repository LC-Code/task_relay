import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react';
import { CHAT_TEXT_MAX } from '@taskrelay/shared';
import { AgentChatPanel } from '../components/AgentChatPanel';
import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { NewTaskDialog } from '../components/NewTaskDialog';
import { Select } from '../components/Select';
import { ApiError } from '../api/client';
import { chatErrorText } from '../constants';
import { formatDateTime, formatRelativeTime } from '../format';
import { useIsMobile } from '../hooks/useIsMobile';
import { useAuth } from '../state/auth';
import { navigate } from '../router';
import type { ChatSession, ChatSessionListItem, Project } from '../api/types';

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
}

/** 会话列表轻轮询间隔（状态/预览同步——他端建任务关会话、Agent 回复后预览更新） */
const LIST_POLL_MS = 10_000;

/**
 * 会话中心（T-63）：按项目浏览全部聊一聊会话——active 可继续聊（关闭对话框/刷新/换设备
 * 均可找回），closed 只读但可「从对话生成」转任务（summarize 已放宽 closed）。
 * 生命周期：显式「结束」操作（对话框与草稿态不再产生空会话，T-α 起 24h 懒回收已移除）。
 * 新建会话：页头「新建会话」→ 项目 + 主题表单 → 建会话并以主题作为第一条用户消息发出，
 * 随即打开新会话（首句被拒如表单错误指引保留，重试只补发不重复建会话）。
 * 布局：左列会话列表（active 优先 + 时间倒序），右列选中会话面板（复用 AgentChatPanel，
 * key=session.id 切换重挂载）+ 操作行（active=结束 / closed=转为任务）。
 */
export function ChatsPage({ selectedProjectId = null, onSelectProject, sessionId = null, newSessionProjectId }: ChatsPageProps): ReactElement {
  const { client } = useAuth();
  const isMobile = useIsMobile();
  const [sessions, setSessions] = useState<ChatSessionListItem[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);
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

  const load = useCallback(() => {
    Promise.all([client.listChatSessions(), client.listProjects()])
      .then(([s, p]) => {
        if (!aliveRef.current) return;
        setSessions(s);
        setProjects(p);
        setError(null);
      })
      .catch((err: unknown) => {
        if (aliveRef.current) setError(err instanceof ApiError ? chatErrorText(err.code) : 'load_failed');
      });
  }, [client]);

  useEffect(() => {
    load();
    const timer = setInterval(load, LIST_POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  /** 路由注入选中（#/chats/:id ↔ 列表点击双向同源）：hash 变化回写本地选中，
   *  点击侧同步写 URL（见 openSession/closeSession）——直连渲染（无路由壳）时本地态独立生效 */
  useEffect(() => {
    setSelectedId(sessionId);
  }, [sessionId]);

  /** 选中会话：GET 详情（面板需要完整 ChatSession；列表项不含 session_id） */
  useEffect(() => {
    if (selectedId === null) {
      setSelected(null);
      return;
    }
    let cancelled = false;
    client
      .getChatSession(selectedId)
      .then((res) => {
        if (!cancelled && aliveRef.current) setSelected(res.session);
      })
      .catch(() => {
        if (!cancelled && aliveRef.current) setSelected(null);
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

  /** 显式结束（DELETE 幂等关会话）：closed 后刷新列表 + 面板转只读 */
  const handleEnd = async (): Promise<void> => {
    if (selectedId === null || ending) return;
    setEnding(true);
    try {
      await client.deleteChatSession(selectedId);
      setSelected((prev) => (prev ? { ...prev, status: 'closed' } : prev));
      load();
    } catch (err) {
      setError(err instanceof ApiError ? chatErrorText(err.code) : 'request_failed');
    } finally {
      setEnding(false);
    }
  };

  /** 建任务成功：会话已由 Hub 关闭 → 刷新列表 + 关对话框（onCreated 已导航去任务页） */
  const handleCreated = (): void => {
    setCreateOpen(false);
    setSelected((prev) => (prev ? { ...prev, status: 'closed' } : prev));
    load();
  };

  /* ---------- 新建会话（主题作为第一条消息） ---------- */

  const [newOpen, setNewOpen] = useState(false);
  const [newProjectId, setNewProjectId] = useState('');
  const [newTopic, setNewTopic] = useState('');
  const [creating, setCreating] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);
  /** 已建但首句未发出（如 Agent 离线被拒）的会话：重试只补发首句，不重复建会话；
   *  换项目 / 关闭对话框 / 成功后清空——遗留 active 会话可在列表找回（同 T-63 生命周期语义） */
  const createdRef = useRef<ChatSession | null>(null);

  /** 打开新建表单：项目预选当前过滤（缺省首个项目），主题清空 */
  const openNewForm = (): void => {
    setNewProjectId(selectedProjectId !== null ? String(selectedProjectId) : projects.length > 0 ? String(projects[0].id) : '');
    setNewTopic('');
    setNewError(null);
    createdRef.current = null;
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
    setNewError(null);
    createdRef.current = null;
    setNewOpen(true);
  }, [newSessionProjectId, projects, selectedProjectId]);

  const closeNewForm = (): void => {
    createdRef.current = null;
    setNewOpen(false);
  };

  /** 提交：建会话（createdRef 幂等一次）→ 主题作为第一条用户消息发出 → 刷新列表并打开新会话。
   *  首句被拒（409 no_agent_online 等）→ 表单保留主题与错误指引，重试只补发消息 */
  const submitNew = async (): Promise<void> => {
    if (creating) return;
    const topic = newTopic.trim();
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
      let s = createdRef.current;
      if (s === null) {
        s = await client.createChatSession(Number(newProjectId));
        createdRef.current = s;
      }
      await client.postChatMessage(s.id, topic);
      createdRef.current = null;
      setNewOpen(false);
      load();
      openSession(s.id);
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

  /** 换项目 = 丢弃已建的会话归属（重试将另建新会话；旧会话保留 active 可在列表找回） */
  const onNewProjectChange = (value: string): void => {
    setNewProjectId(value);
    createdRef.current = null;
  };

  const visible = (sessions ?? []).filter((s) => selectedProjectId === null || s.project_id === selectedProjectId);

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

  /** 会话列表项：移动端 = 主题行 + 状态徽章 + 消息数/相对时间（T-69 精简，约 2 行）；
   *  PC 左列 = 项目名行 + 预览 + 消息数/精确时间（原形态不动） */
  const sessionItems = visible.map((s) => (
    <li key={s.id}>
      <button
        type="button"
        className={s.id === selectedId ? 'chats-item active' : 'chats-item'}
        data-testid={`chats-item-${s.id}`}
        aria-pressed={s.id === selectedId}
        onClick={() => openSession(s.id)}
      >
        {isMobile ? (
          <>
            <span className="chats-item-top">
              <span className="chats-item-topic" data-testid={`chats-item-topic-${s.id}`}>
                {s.preview ?? (s.summary ? s.summary.title : '（暂无消息）')}
              </span>
              <span className={s.status === 'active' ? 'chat-status-badge active' : 'chat-status-badge'} data-testid={`chats-status-${s.id}`}>
                {s.status === 'active' ? '进行中' : '已结束'}
              </span>
            </span>
            {/* 无消息时主题行已示「（暂无消息）」，meta 不再重复「0 条消息」 */}
            <span className="chats-item-meta hint">
              {s.message_count > 0 ? `${s.message_count} 条消息 · ` : ''}
              {formatRelativeTime(s.updated_at)}
            </span>
          </>
        ) : (
          <>
            <span className="chats-item-top">
              <span className="chats-item-project">{projectName(s.project_id)}</span>
              <span className={s.status === 'active' ? 'chat-status-badge active' : 'chat-status-badge'} data-testid={`chats-status-${s.id}`}>
                {s.status === 'active' ? '进行中' : '已结束'}
              </span>
            </span>
            <span className="chats-item-preview">{s.preview ?? (s.summary ? s.summary.title : '（暂无消息）')}</span>
            <span className="chats-item-meta hint">
              {s.message_count} 条消息 · {formatDateTime(s.updated_at)}
            </span>
          </>
        )}
      </button>
    </li>
  ));

  return (
    <div className="chats-page page" data-testid="chats-page">
      <header className="board-header">
        <h1>会话</h1>
        <span className="chats-header-actions">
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
      </header>
      <div className="page-body">
      {/* 页面级模块说明（T-63；T-69 移动端不再展示） */}
      {isMobile ? null : (
        <p className="page-desc" data-testid="chats-page-desc">
          需求沟通会话中心：点「新建会话」选项目、填主题（主题作为第一条消息开启沟通）；进行中的会话可随时回来继续聊（关闭新建任务对话框不会丢失）；已结束的会话只读留档，可「转为任务」把对话总结回填建任务。
        </p>
      )}
      {error ? (
        <p role="alert" data-testid="chats-error" className="form-error">
          操作失败：{error}
        </p>
      ) : null}

      {sessions === null ? (
        <p className="hint">加载中…</p>
      ) : visible.length === 0 && !selected ? (
        <p className="empty">暂无会话——点「新建会话」输入主题直接开聊，或在新建任务对话框点「聊一聊」</p>
      ) : isMobile ? (
        selected ? (
          /* 移动端全屏对话（设计稿⑤）：返回头（状态 + 结束/转为任务）+ 面板吃满；‹ 返回列表 */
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
              <span className={selected.status === 'active' ? 'chat-status-badge active' : 'chat-status-badge'}>
                {selected.status === 'active' ? '进行中' : '已结束'}
              </span>
              <span className="chats-detail-actions">
                {selected.status === 'active' ? (
                  <button type="button" data-testid="chats-end" disabled={ending} onClick={() => void handleEnd()}>
                    {ending ? '结束中…' : '结束'}
                  </button>
                ) : (
                  <button type="button" data-testid="chats-to-task" onClick={() => setCreateOpen(true)}>
                    <Icon name="git-branch" />
                    转为任务
                  </button>
                )}
              </span>
            </header>
            <AgentChatPanel
              key={selected.id}
              session={selected}
              client={client}
              pollIntervalMs={2_000}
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
                  <span className={selected.status === 'active' ? 'chat-status-badge active' : 'chat-status-badge'}>
                    {selected.status === 'active' ? '进行中' : '已结束（只读）'}
                  </span>
                  <span className="hint">
                    {projectName(selected.project_id)} · {formatDateTime(selected.updated_at)}
                  </span>
                  <span className="chats-detail-actions">
                    {selected.status === 'active' ? (
                      <button type="button" data-testid="chats-end" disabled={ending} onClick={() => void handleEnd()}>
                        <Icon name="check" />
                        {ending ? '结束中…' : '结束会话'}
                      </button>
                    ) : (
                      <button type="button" data-testid="chats-to-task" onClick={() => setCreateOpen(true)}>
                        <Icon name="git-branch" />
                        转为任务
                      </button>
                    )}
                  </span>
                </div>
                <AgentChatPanel
                  key={selected.id}
                  session={selected}
                  client={client}
                  pollIntervalMs={2_000}
                  onClose={closeSession}
                />
              </>
            ) : (
              <p className="hint chats-detail-empty">从左侧选择一个会话查看对话；进行中的会话可直接继续沟通。</p>
            )}
          </div>
        </div>
      )}

      {createOpen && selected ? (
        <NewTaskDialog
          projects={projects}
          initialChatSession={selected}
          defaultProjectId={selected.project_id}
          onClose={() => setCreateOpen(false)}
          onCreated={handleCreated}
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

            <label htmlFor="chats-new-topic">会话主题</label>
            <textarea
              id="chats-new-topic"
              data-testid="chats-new-topic"
              rows={3}
              maxLength={CHAT_TEXT_MAX}
              value={newTopic}
              placeholder="想沟通的需求或问题，例如「我想给报表页加导出功能，不确定 CSV 还是 Excel」"
              disabled={creating}
              onChange={(e) => setNewTopic(e.target.value)}
              onKeyDown={onNewTopicKeyDown}
            />
            <span className="field-hint">主题将作为第一条消息发给 Agent，开启沟通（Enter 提交，Shift+Enter 换行）</span>

            {newError ? (
              <p role="alert" className="form-error" data-testid="chats-new-error">
                {newError}
              </p>
            ) : null}

            <div className="form-actions">
              <button type="button" onClick={closeNewForm} disabled={creating}>
                取消
              </button>
              <button type="submit" data-testid="chats-new-submit" disabled={creating || !newProjectId}>
                {creating ? '创建中…' : '开始沟通'}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
      </div>
    </div>
  );
}
