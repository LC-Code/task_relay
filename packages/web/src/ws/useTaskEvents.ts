import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { queryCacheGet, queryCacheSet } from '../cache/queryCache';
import { parseJsonSafe } from '../format';
import type { TaskEvent, UserPushFrame } from '../api/types';
import type { UserSocketStore } from './socket';

export interface NormalizedTaskEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt?: string;
}

function normalizeRow(row: TaskEvent): NormalizedTaskEvent {
  return {
    seq: row.seq,
    type: row.type,
    payload: parseJsonSafe<Record<string, unknown>>(row.payload, {}) ?? {},
    createdAt: row.created_at,
  };
}

function isEventFrame(frame: unknown): frame is Extract<UserPushFrame, { type: 'task.event' }> {
  return (
    typeof frame === 'object' &&
    frame !== null &&
    (frame as { type?: unknown }).type === 'task.event' &&
    typeof (frame as { seq?: unknown }).seq === 'number'
  );
}

/**
 * 任务实时进度流：REST 初始加载 + WS task.event 增量 + 断线重连 after_seq 补传。
 * maxSeq 单调递增；重复 seq（WS 帧与补传重叠）去重。
 * T-117 查询缓存：事件流按 publicId 为键种子化——二次进入立即渲染旧流（游标从缓存
 * max seq 衔接，后台 REST 全量重取按 seq 去重合并），避免详情已呈现而进度流空窗。
 */
export function useTaskEvents(
  publicId: string | null,
  client: ApiClient,
  store: UserSocketStore | null,
): { events: NormalizedTaskEvent[]; loading: boolean; error: string | null } {
  const cacheKey = publicId !== null ? cacheKeys.taskEvents(publicId) : null;
  const [events, setEvents] = useState<NormalizedTaskEvent[]>(() =>
    cacheKey !== null ? (queryCacheGet<NormalizedTaskEvent[]>(cacheKey) ?? []) : [],
  );
  // 缓存命中 = 已有数据可呈现 → 不进 loading（骨架/占位留给首次无缓存）
  const [loading, setLoading] = useState(() => cacheKey === null || queryCacheGet<NormalizedTaskEvent[]>(cacheKey) === undefined);
  const [error, setError] = useState<string | null>(null);
  const maxSeqRef = useRef(events.length > 0 ? events[events.length - 1].seq : -1);

  const appendRows = useCallback((rows: TaskEvent[]): void => {
    const fresh = rows
      .filter((r) => r.seq > maxSeqRef.current)
      .sort((a, b) => a.seq - b.seq)
      .map(normalizeRow);
    if (fresh.length === 0) return;
    maxSeqRef.current = fresh[fresh.length - 1]?.seq ?? maxSeqRef.current;
    setEvents((prev) => {
      const seen = new Set(prev.map((e) => e.seq));
      const merged = [...prev, ...fresh.filter((e) => !seen.has(e.seq))];
      return merged.sort((a, b) => a.seq - b.seq);
    });
  }, []);

  // 初始加载（publicId 变化时重置游标；T-117：以新键缓存种子化而非清空——
  // 命中即旧流立即在屏，未命中才回空 + loading）
  useEffect(() => {
    if (!publicId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    const cached = queryCacheGet<NormalizedTaskEvent[]>(cacheKeys.taskEvents(publicId));
    maxSeqRef.current = cached !== undefined && cached.length > 0 ? cached[cached.length - 1].seq : -1;
    setEvents(cached ?? []);
    setError(null);
    setLoading(cached === undefined);
    client
      .listEvents(publicId)
      .then((rows) => {
        if (!cancelled) appendRows(rows);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'events_load_failed');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [publicId, client, appendRows]);

  // 写回缓存（T-117）：初始全量 / WS 增量 / 重连补传三路变更统一落缓存，下次进入种子化生效
  useEffect(() => {
    if (cacheKey !== null && events.length > 0) queryCacheSet(cacheKey, events);
  }, [cacheKey, events]);

  // WS 增量帧
  useEffect(() => {
    if (!store || !publicId) return;
    return store.onFrame((frame) => {
      if (!isEventFrame(frame) || frame.task_id !== publicId) return;
      if (frame.seq <= maxSeqRef.current) return;
      maxSeqRef.current = frame.seq;
      // 推送帧不带 created_at → 以到达时间作排序键（对话流按时间合并消息/进度时需要）
      setEvents((prev) =>
        prev.some((e) => e.seq === frame.seq)
          ? prev
          : [
              ...prev,
              { seq: frame.seq, type: frame.event_type, payload: frame.payload ?? {}, createdAt: new Date().toISOString() },
            ].sort((a, b) => a.seq - b.seq),
      );
    });
  }, [store, publicId]);

  // 断线重连 → after_seq 补传
  useEffect(() => {
    if (!store || !publicId) return;
    return store.onReconnect(() => {
      client
        .listEvents(publicId, maxSeqRef.current)
        .then(appendRows)
        .catch(() => {
          /* 补传失败：等待下一次重连/手动刷新 */
        });
    });
  }, [store, publicId, client, appendRows]);

  return { events, loading, error };
}