import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../api/client';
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
 */
export function useTaskEvents(
  publicId: string | null,
  client: ApiClient,
  store: UserSocketStore | null,
): { events: NormalizedTaskEvent[]; loading: boolean; error: string | null } {
  const [events, setEvents] = useState<NormalizedTaskEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const maxSeqRef = useRef(-1);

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

  // 初始加载（publicId 变化时重置游标）
  useEffect(() => {
    if (!publicId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    maxSeqRef.current = -1;
    setEvents([]);
    setError(null);
    setLoading(true);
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