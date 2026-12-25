/**
 * ChangesPanel 单元面（T-79 右栏文件改动卡）：甲阶段事件时间线形态（Edit/Write 聚合、
 * Read/Bash 不留痕、点击展开改动时间线）/ 乙阶段 PR 式 live diff（+/− 行数、逐文件展开、
 * 截断标注）/ 终态后不渲染（结果卡「变更与提交」不重复）/ 空态不渲染。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChangesPanel, type LiveDiffState } from '../../src/components/ChangesPanel';
import { formatChatTime } from '../../src/format';
import { task as taskFixture } from '../helpers/fixtures';
import type { NormalizedTaskEvent } from '../../src/ws/useTaskEvents';
import type { Task } from '../../src/api/types';

function ev(seq: number, type: string, payload: Record<string, unknown>, createdAt = '2026-12-18T08:00:00.000Z'): NormalizedTaskEvent {
  return { seq, type, payload, createdAt };
}

const LIVE: LiveDiffState = {
  diff: [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,3 @@',
    ' old',
    '+added',
    '-removed',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1 +1,2 @@',
    '+new',
  ].join('\n'),
  truncated: false,
  updatedAt: '2026-12-18T08:01:00.000Z',
};

function renderPanel(over: { task?: Task; events?: NormalizedTaskEvent[]; liveDiff?: LiveDiffState | null } = {}) {
  const { task = taskFixture({ status: 'running' }), events = [], liveDiff = null } = over;
  return render(<ChangesPanel task={task} events={events} liveDiff={liveDiff} />);
}

describe('ChangesPanel', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('无文件改动（只读工具/空事件）→ 整卡不渲染（卡随首个改动出现）', () => {
    renderPanel({ events: [ev(1, 'tool_use', { name: 'Read', input: { file_path: 'r.ts' } })] });
    expect(screen.queryByTestId('changes-panel')).toBeNull();
    renderPanel({});
    expect(screen.queryByTestId('changes-panel')).toBeNull();
  });

  it('甲阶段：Edit/Write 聚合改动文件清单（文件名 + 改动次数），Read/Bash/Grep 不留痕', () => {
    renderPanel({
      events: [
        ev(1, 'tool_use', { name: 'Bash', input: { cmd: 'ls' } }),
        ev(2, 'tool_use', { name: 'Edit', input: { file_path: 'src/a.ts' } }, '2026-12-18T08:00:10.000Z'),
        ev(3, 'tool_use', { name: 'Grep', input: { pattern: 'x' } }),
        ev(4, 'tool_use', { name: 'Write', input: { file_path: 'src/b.ts' } }, '2026-12-18T08:00:30.000Z'),
        ev(5, 'tool_use', { name: 'Edit', input: { file_path: 'src/a.ts' } }, '2026-12-18T08:00:40.000Z'),
        ev(6, 'tool_result', { text: 'ok' }),
      ],
    });
    const panel = screen.getByTestId('changes-panel');
    expect(within(panel).getByTestId('changes-live')).toHaveTextContent('实时');
    const files = within(panel).getAllByTestId(/^changes-file-\d+$/);
    expect(files).toHaveLength(2); // Bash/Grep/tool_result 不留痕；src/a.ts 聚合 2 次
    expect(files[0]).toHaveTextContent('src/a.ts');
    expect(files[0]).toHaveTextContent('2 次改动');
    expect(files[1]).toHaveTextContent('src/b.ts');
    expect(files[1]).toHaveTextContent('1 次改动');
  });

  it('甲阶段：点击文件展开改动事件时间线（工具 + 各自时刻）', async () => {
    const user = userEvent.setup();
    renderPanel({
      events: [
        ev(2, 'tool_use', { name: 'Edit', input: { file_path: 'src/a.ts' } }, '2026-12-18T08:00:10.000Z'),
        ev(5, 'tool_use', { name: 'MultiEdit', input: { file_path: 'src/a.ts' } }, '2026-12-18T08:00:40.000Z'),
      ],
    });
    const file = screen.getByTestId('changes-file-0');
    await user.click(file.querySelector('summary') as HTMLElement);
    const timeline = within(file).getByTestId('changes-timeline-0');
    const rows = within(timeline).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Edit');
    expect(rows[0].textContent).toContain(formatChatTime('2026-12-18T08:00:10.000Z'));
    expect(rows[1]).toHaveTextContent('MultiEdit');
  });

  it('乙阶段：live diff → PR 式逐文件 +/− 行数与 diff 切片展开；截断带标注', async () => {
    const user = userEvent.setup();
    renderPanel({ events: [ev(1, 'tool_use', { name: 'Edit', input: { file_path: 'src/a.ts' } })], liveDiff: { ...LIVE, truncated: true } });
    const panel = screen.getByTestId('changes-panel');
    expect(within(panel).getByTestId('changes-truncated')).toHaveTextContent('截断');
    const files = within(panel).getAllByTestId(/^changes-file-\d+$/);
    expect(files).toHaveLength(2);
    expect(files[0]).toHaveTextContent('src/a.ts');
    expect(within(files[0]).getByText('+1')).toBeInTheDocument();
    expect(within(files[0]).getByText('-1')).toBeInTheDocument();
    // 事件时间线形态被 PR 式取代（无「次改动」计数）
    expect(within(panel).queryByText(/次改动/)).toBeNull();
    await user.click(within(files[0]).getByTestId('changes-file-0-toggle'));
    const diff = within(files[0]).getByTestId('changes-diff-0');
    expect(diff.querySelector('.diff-row-add')).toHaveTextContent('added');
    expect(diff.querySelector('.diff-row-del')).toHaveTextContent('removed');
    expect(diff.querySelectorAll('.diff-row-hunk')).toHaveLength(1);
  });

  it('乙阶段：live diff 为空串 → 回落甲阶段事件时间线', () => {
    renderPanel({
      events: [ev(1, 'tool_use', { name: 'Edit', input: { file_path: 'src/a.ts' } })],
      liveDiff: { diff: '', truncated: false, updatedAt: null },
    });
    expect(screen.getByTestId('changes-file-0')).toHaveTextContent('1 次改动');
  });

  it('终态后不渲染：执行中文件卡收进结果卡「变更与提交」，不重复展示', () => {
    for (const status of ['done', 'failed', 'cancelled'] as const) {
      const { unmount } = renderPanel({
        task: taskFixture({ status, diff_snapshot: LIVE.diff }),
        events: [ev(1, 'tool_use', { name: 'Edit', input: { file_path: 'a.ts' } })],
        liveDiff: LIVE,
      });
      expect(screen.queryByTestId('changes-panel')).toBeNull();
      unmount();
    }
  });
});
