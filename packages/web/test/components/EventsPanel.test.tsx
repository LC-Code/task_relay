import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { EventsPanel } from '../../src/components/EventsPanel';
import type { NormalizedTaskEvent } from '../../src/ws/useTaskEvents';

function ev(over: Partial<NormalizedTaskEvent>): NormalizedTaskEvent {
  return { seq: 1, type: 'text', payload: {}, ...over };
}

describe('EventsPanel', () => {
  it('连续工具调用合并为单个折叠组：聚合标题 + 组内逐条 seq 行', () => {
    render(
      <EventsPanel
        events={[
          ev({ seq: 1, type: 'tool_use', payload: { tool: 'Read', target: 'a.ts' } }),
          ev({ seq: 2, type: 'tool_use', payload: { tool: 'Read', target: 'b.ts' } }),
          ev({ seq: 3, type: 'tool_use', payload: { name: 'Bash', input: { cmd: 'ls' } } }),
        ]}
        loading={false}
        error={null}
      />,
    );
    const panel = screen.getByTestId('events-panel');
    const groups = within(panel).getAllByTestId(/event-group-/);
    expect(groups).toHaveLength(1);
    expect(within(groups[0]).getByTestId('group-summary')).toHaveTextContent('Read×2 · Bash');
    // 组内保留逐条 seq 行（WS 增量/补传断言依赖 event-N）
    expect(within(groups[0]).getByTestId('event-1')).toHaveTextContent('a.ts');
    expect(within(groups[0]).getByTestId('event-2')).toHaveTextContent('b.ts');
    expect(within(groups[0]).getByTestId('event-3')).toHaveTextContent('ls');
  });

  it('text 事件渲染为叙述段落并带 event seq testid', () => {
    render(<EventsPanel events={[ev({ seq: 1, type: 'text', payload: { text: 'hello' } })]} loading={false} error={null} />);
    expect(screen.getByTestId('event-1')).toHaveTextContent('hello');
  });

  it('统计行给出文本/工具调用计数', () => {
    render(
      <EventsPanel
        events={[
          ev({ seq: 1, type: 'text', payload: { text: 'a' } }),
          ev({ seq: 2, type: 'tool_use', payload: { tool: 'Read', target: 'x' } }),
          ev({ seq: 3, type: 'tool_use', payload: { tool: 'Edit', target: 'y' } }),
        ]}
        loading={false}
        error={null}
      />,
    );
    const stats = screen.getByTestId('progress-stats');
    expect(stats).toHaveTextContent('文本 1');
    expect(stats).toHaveTextContent('工具调用 2');
  });

  it('tool_result 噪音不渲染', () => {
    render(
      <EventsPanel
        events={[
          ev({ seq: 1, type: 'tool_result', payload: { out: 'huge' } }),
          ev({ seq: 2, type: 'text', payload: { text: 'done' } }),
        ]}
        loading={false}
        error={null}
      />,
    );
    expect(screen.queryByText('工具结果')).toBeNull();
    expect(screen.getByTestId('event-2')).toHaveTextContent('done');
  });

  it('text 事件 payload 无 text 字段 → JSON 兜底', () => {
    render(<EventsPanel events={[ev({ seq: 1, type: 'text', payload: { other: 2 } })]} loading={false} error={null} />);
    expect(screen.getByTestId('event-1')).toHaveTextContent('{"other":2}');
  });

  it('loading / error / 空态', () => {
    const { rerender } = render(<EventsPanel events={[]} loading error={null} />);
    expect(screen.getByTestId('events-panel')).toHaveTextContent('加载事件');
    rerender(<EventsPanel events={[]} loading={false} error="boom" />);
    expect(screen.getByTestId('events-panel')).toHaveTextContent('boom');
    rerender(<EventsPanel events={[]} loading={false} error={null} />);
    expect(screen.getByTestId('events-panel')).toHaveTextContent('暂无事件');
  });
});