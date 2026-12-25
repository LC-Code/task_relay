/**
 * EventsPanel 单元面：进度气泡头部时间口径（T-61 时区回归）。
 * 组件本体现为第三方审计入口（xss.tp / wsReconnect.tp 覆盖渲染契约），
 * 此处聚焦 atOfSeq 时间链路：REST 落库无时区标记 UTC 串按 UTC 解析、WS ISO Z 串原样。
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EventsPanel } from '../../src/components/EventsPanel';
import { formatChatTime } from '../../src/format';
import type { NormalizedTaskEvent } from '../../src/ws/useTaskEvents';

function renderPanel(events: NormalizedTaskEvent[]): void {
  render(<EventsPanel events={events} loading={false} error={null} />);
}

describe('EventsPanel · 时区回归（T-61）', () => {
  it('进度气泡头部时间：无标记 UTC 串按 UTC 时刻解析显示中文短格式（东八区不再早 8h）', () => {
    renderPanel([{ seq: 3, type: 'text', payload: { text: '开始执行' }, createdAt: '2026-12-23 17:21:58' }]);
    expect(screen.getByTestId('event-3').querySelector('.msg-time')?.textContent).toBe(
      formatChatTime('2026-12-23 17:21:58'),
    );
  });

  it('WS 实时事件（ISO Z 串）原样解析——与 REST 口径统一（同一时刻显示一致）', () => {
    renderPanel([{ seq: 4, type: 'text', payload: { text: '继续' }, createdAt: '2026-12-23T09:21:58.000Z' }]);
    expect(screen.getByTestId('event-4').querySelector('.msg-time')?.textContent).toBe(
      formatChatTime('2026-12-23T09:21:58.000Z'),
    );
    // 口径统一：REST 无标记 UTC 串与 WS ISO Z 串同一时刻 → 同一显示（T-78 前为 toLocaleString，同口径）
    expect(formatChatTime('2026-12-23 09:21:58')).toBe(formatChatTime('2026-12-23T09:21:58.000Z'));
  });

  it('createdAt 缺失 → 排序键沉底（+∞），气泡不渲染时间', () => {
    renderPanel([{ seq: 5, type: 'text', payload: { text: '无时间戳' } }]);
    expect(screen.getByTestId('event-5')).toBeInTheDocument();
    expect(screen.getByTestId('event-5').querySelector('.msg-time')).toBeNull();
  });
});
