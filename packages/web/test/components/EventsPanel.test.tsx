import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EventsPanel } from '../../src/components/EventsPanel';
import type { NormalizedTaskEvent } from '../../src/ws/useTaskEvents';

function ev(over: Partial<NormalizedTaskEvent>): NormalizedTaskEvent {
  return { seq: 1, type: 'text', payload: {}, ...over };
}

describe('EventsPanel', () => {
  it('text/tool_use/tool_result/gap/未知类型各分支渲染', () => {
    render(
      <EventsPanel
        events={[
          ev({ seq: 1, type: 'text', payload: { text: 'hello' } }),
          ev({ seq: 2, type: 'tool_use', payload: { name: 'Bash', input: { cmd: 'ls' } } }),
          ev({ seq: 3, type: 'tool_use', payload: {} }),
          ev({ seq: 4, type: 'tool_result', payload: { out: 'ok' } }),
          ev({ seq: 5, type: 'gap', payload: {} }),
          ev({ seq: 6, type: 'custom_x', payload: { a: 1 } }),
        ]}
        loading={false}
        error={null}
      />,
    );
    const panel = screen.getByTestId('events-panel');
    expect(panel).toHaveTextContent('hello');
    expect(panel).toHaveTextContent('Bash');
    expect(panel).toHaveTextContent('"cmd":"ls"');
    // tool_use 无 input → 仅名称
    expect(screen.getByTestId('event-3')).toHaveTextContent('工具调用');
    expect(screen.getByTestId('event-4')).toHaveTextContent('工具结果');
    expect(screen.getByTestId('event-4')).toHaveTextContent('{"out":"ok"}');
    expect(screen.getByTestId('event-5')).toHaveTextContent('事件缺口');
    expect(screen.getByTestId('event-6')).toHaveTextContent('custom_x');
    expect(screen.getByTestId('event-6')).toHaveTextContent('{"a":1}');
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