import { useEffect, useRef, useState, type ReactElement } from 'react';
import { isTerminal } from '@taskrelay/shared';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { CHAT_STATUS_LABELS, chatErrorText } from '../constants';
import { formatRelativeTime } from '../format';
import { Icon } from './Icon';
import { Modal } from './Modal';
import type { ChatSession, ChatSessionListItem } from '../api/types';

export interface SessionPickerModalProps {
  /** 列表范围：仅列出该项目的会话（草稿态沟通面板 = 当前表单所选项目） */
  projectId: number;
  /** 选中回调（面板载入该会话历史并绑定；项目字段随之锁定） */
  onPick: (session: ChatSession) => void;
  onClose: () => void;
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
  /** 搜索防抖毫秒（测试注入小值加速；缺省 300） */
  debounceMs?: number;
}

/** 搜索防抖缺省 300ms（两处搜索框同一手感） */
const DEFAULT_DEBOUNCE_MS = 300;

/**
 * 选择已有会话弹窗（T-81）：新建任务对话框「聊一聊」草稿态从弹窗列表绑定本项目已有
 * active 会话建任务（明确不用下拉——下拉行信息展示有限）。仅列出 active 且未被非终态
 * 任务占用的会话（占用过滤纯前端投影；Hub 建任务四校验仍为权威，竞态 409 兜底）。
 * 搜索框：主题 ∪ 聊天内容关键字检索（服务端 q 参数，前端 300ms 防抖），内容命中行显示
 * 「命中：…片段」、主题命中行显示「主题命中」标识；清空恢复原列表。
 * 行内展示：主题（summary 标题，缺省回落最近消息）/ 状态徽章 / 最近消息预览 / 更新时间 /
 * 消息数。点行选中：取会话详情校验仍为 active（列表到点选间隙可能已转化/关闭——失败行内
 * 提示不关闭弹窗），成功回调父层绑定并关闭（✕ 与遮罩关闭零副作用）。
 */
export function SessionPickerModal({ projectId, onPick, onClose, client, debounceMs = DEFAULT_DEBOUNCE_MS }: SessionPickerModalProps): ReactElement {
  const api = client ?? getDefaultClient();
  const [search, setSearch] = useState('');
  const [searchQ, setSearchQ] = useState('');
  const [sessions, setSessions] = useState<ChatSessionListItem[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const [pickingId, setPickingId] = useState<number | null>(null);
  const aliveRef = useRef(true);
  useEffect(
    () => () => {
      aliveRef.current = false;
    },
    [],
  );

  // 搜索防抖（300ms）：输入停顿才发起检索；清空立即恢复原列表
  useEffect(() => {
    const t = setTimeout(() => setSearchQ(search.trim()), debounceMs);
    return () => clearTimeout(t);
  }, [search, debounceMs]);

  useEffect(() => {
    let alive = true;
    setLoadError(null);
    api
      .listChatSessions(projectId, 'active', searchQ === '' ? undefined : searchQ)
      .then((list) => {
        if (alive) setSessions(list);
      })
      .catch((err: unknown) => {
        if (alive) setLoadError(err instanceof ApiError ? chatErrorText(err.code) : '加载失败，请重试');
      });
    return () => {
      alive = false;
    };
  }, [api, projectId, searchQ]);

  // 占用过滤（纯前端投影）：active 但绑定非终态任务的会话 = 伴随频道，不可另绑新任务
  const candidates = (sessions ?? []).filter((s) => s.task == null || isTerminal(s.task.status));

  /** 点行选中：取详情确认仍是 active（失守则行内提示、弹窗不关），成功回调父层绑定 */
  const pick = async (id: number): Promise<void> => {
    if (pickingId !== null) return;
    setPickingId(id);
    setPickError(null);
    try {
      const res = await api.getChatSession(id);
      if (!aliveRef.current) return;
      if (res.session.status !== 'active') {
        setPickError('该会话已不在进行中状态，无法绑定');
        return;
      }
      onPick(res.session);
    } catch (err) {
      if (aliveRef.current) setPickError(err instanceof ApiError ? chatErrorText(err.code) : '加载失败，请重试');
    } finally {
      if (aliveRef.current) setPickingId(null);
    }
  };

  return (
    <Modal testId="chat-session-picker" title="选择已有会话" onClose={onClose}>
      <div className="session-picker" data-testid="session-picker">
        <div className="session-picker-search">
          <Icon name="search" size={14} />
          <input
            data-testid="chat-session-search"
            aria-label="搜索会话"
            value={search}
            placeholder="搜主题或聊天内容…"
            maxLength={100}
            onChange={(e) => {
              setSearch(e.target.value);
              setPickError(null);
            }}
          />
        </div>

        {loadError ? (
          <p role="alert" className="form-error" data-testid="session-picker-error">
            {loadError}
          </p>
        ) : null}
        {pickError ? (
          <p role="alert" className="form-error" data-testid="session-picker-pick-error">
            {pickError}
          </p>
        ) : null}

        {sessions === null ? (
          <p className="hint" data-testid="session-picker-loading">
            加载中…
          </p>
        ) : candidates.length === 0 ? (
          <p className="empty" data-testid="session-picker-empty">
            {searchQ === ''
              ? '本项目暂无可绑定的沟通会话（仅列出进行中且未被任务占用的会话）'
              : '无匹配会话——试试其他关键字'}
          </p>
        ) : (
          <ul className="session-picker-list" data-testid="session-picker-list">
            {candidates.map((s) => {
              const title = s.summary?.title ?? s.preview ?? '（暂无消息）';
              const metaParts: string[] = [];
              if (s.summary && s.preview) metaParts.push(`最近：${s.preview}`);
              metaParts.push(formatRelativeTime(s.updated_at));
              if (s.message_count > 0) metaParts.push(`${s.message_count} 条`);
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    className="session-picker-item"
                    data-testid={`chat-session-option-${s.id}`}
                    disabled={pickingId !== null}
                    onClick={() => void pick(s.id)}
                  >
                    <span className="session-picker-item-top">
                      <span className="session-picker-item-title" data-testid={`chat-session-option-title-${s.id}`}>
                        {title}
                      </span>
                      <span className={`chat-status-badge ${s.status}`}>{CHAT_STATUS_LABELS[s.status] ?? s.status}</span>
                    </span>
                    <span className="session-picker-item-meta hint">{metaParts.join(' · ')}</span>
                    {s.match?.kind === 'content' ? (
                      <span className="session-picker-match" data-testid={`chat-session-match-${s.id}`}>
                        命中：{s.match.snippet ?? ''}
                      </span>
                    ) : s.match?.kind === 'topic' ? (
                      <span className="session-picker-match hint" data-testid={`chat-session-match-${s.id}`}>
                        主题命中
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <p className="hint session-picker-foot">仅列出本项目进行中且未被任务占用的会话；选中即绑定并关闭弹窗</p>
      </div>
    </Modal>
  );
}
