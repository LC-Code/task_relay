/**
 * ChangesPanel 单元面（T-79 右栏文件改动卡；T-98 清单化 / T-93 终态接力）：甲阶段事件时间线
 * 形态（Edit/Write 聚合、Read/Bash 不留痕、点击展开改动时间线）/ 乙阶段 PR 式文件清单
 * （路径 + 增删统计、无内联展开、截断标注、点击条目开变更详情弹窗按需拉全文）/
 * 终态最终「变更」卡（diff_snapshot 文件列表 + 提交简表、弹窗大视图、无产出不渲染）/ 空态不渲染。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChangesPanel, type LiveDiffState } from '../../src/components/ChangesPanel';
import { formatChatTime } from '../../src/format';
import { ApiClient } from '../../src/api/client';
import { fakeApi, routeTable } from '../helpers/fakeApi';
import { task as taskFixture } from '../helpers/fixtures';
import type { NormalizedTaskEvent } from '../../src/ws/useTaskEvents';
import type { Task } from '../../src/api/types';

function ev(seq: number, type: string, payload: Record<string, unknown>, createdAt = '2026-12-18T08:00:00.000Z'): NormalizedTaskEvent {
  return { seq, type, payload, createdAt };
}

const LIVE: LiveDiffState = {
  files: [
    { path: 'src/a.ts', additions: 1, deletions: 1 },
    { path: 'src/b.ts', additions: 1, deletions: 0 },
  ],
  truncated: false,
  updatedAt: '2026-12-18T08:01:00.000Z',
};

const DIFF_FULL = [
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
].join('\n');

function renderPanel(over: { task?: Task; events?: NormalizedTaskEvent[]; liveDiff?: LiveDiffState | null; diffBody?: unknown } = {}) {
  const { task = taskFixture({ status: 'running' }), events = [], liveDiff = null, diffBody = { diff: DIFF_FULL, truncated: false, updated_at: null } } = over;
  const routes = routeTable({
    'GET /api/tasks/T-1/diff': { body: diffBody },
  });
  const api = fakeApi(routes);
  const client = new ApiClient();
  const view = render(<ChangesPanel task={task} events={events} client={client} liveDiff={liveDiff} />);
  return { ...view, calls: api.calls };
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

  it('乙阶段：live diff 清单 → 文件条目（路径 + 增删统计），无内联展开（无 details/diff 切片）', () => {
    renderPanel({ events: [ev(1, 'tool_use', { name: 'Edit', input: { file_path: 'src/a.ts' } })], liveDiff: { ...LIVE, truncated: true } });
    const panel = screen.getByTestId('changes-panel');
    expect(within(panel).getByTestId('changes-truncated')).toHaveTextContent('截断');
    const files = within(panel).getAllByTestId(/^changes-file-\d+$/);
    expect(files).toHaveLength(2);
    expect(files[0]).toHaveTextContent('src/a.ts');
    expect(within(files[0]).getByText('+1')).toBeInTheDocument();
    expect(within(files[0]).getByText('-1')).toBeInTheDocument();
    // 无内联展开：无 <details> 手风琴、无内联 diff 切片渲染
    expect(files[0].querySelector('details')).toBeNull();
    expect(document.querySelectorAll('[data-testid^="changes-diff-"]').length).toBe(0);
    // 事件时间线形态被 PR 式取代（无「次改动」计数）
    expect(within(panel).queryByText(/次改动/)).toBeNull();
  });

  it('乙阶段：点击条目 → 打开变更详情弹窗并按需拉取 /diff 全文（关闭即卸载停轮询）', async () => {
    const user = userEvent.setup();
    const { calls } = renderPanel({ liveDiff: LIVE });
    // 打开前：不请求 diff 全文（下行帧/REST 只带清单）
    expect(calls.filter((c) => c.path === '/api/tasks/T-1/diff')).toHaveLength(0);
    await user.click(screen.getByTestId('changes-file-0-open'));
    // 弹窗出现（portal 渲染）+ 打开即拉全文
    const modal = await screen.findByTestId('diff-detail-modal');
    expect(within(modal).getByTestId('diff-detail-file-0')).toHaveTextContent('src/a.ts');
    expect(within(modal).getByTestId('diff-detail-view-0').querySelector('.diff-row-add')).toHaveTextContent('added');
    expect(calls.filter((c) => c.path === '/api/tasks/T-1/diff')).toHaveLength(1);
    // Esc 关闭 → 弹窗卸载
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('diff-detail-modal')).toBeNull();
  });

  it('乙阶段：live diff 清单为空 → 回落甲阶段事件时间线', () => {
    renderPanel({
      events: [ev(1, 'tool_use', { name: 'Edit', input: { file_path: 'src/a.ts' } })],
      liveDiff: { files: [], truncated: false, updatedAt: null },
    });
    expect(screen.getByTestId('changes-file-0')).toHaveTextContent('1 次改动');
  });

  it('终态：最终「变更」卡同槽位接力——文件列表（+/− 统计）+ 提交简表（短 sha + message）', async () => {
    const user = userEvent.setup();
    renderPanel({
      task: taskFixture({
        status: 'done',
        diff_snapshot: DIFF_FULL,
        commits_json: JSON.stringify([{ sha: 'abc1234567890', message: 'feat: 完整提交信息' }]),
      }),
    });
    const panel = screen.getByTestId('changes-panel');
    expect(panel.getAttribute('data-final')).toBe('1');
    expect(panel.classList.contains('changes-final')).toBe(true);
    // 头部计数：文件 + 提交
    expect(within(panel).getByTestId('changes-final-count')).toHaveTextContent('（2 文件 · 1 提交）');
    // 执行中「实时」徽标不出现（终态语义）
    expect(within(panel).queryByTestId('changes-live')).toBeNull();
    // 文件列表：逐文件 +/− 统计（复用 DiffFileAccordion）
    const files = within(panel).getAllByTestId(/^final-file-\d+$/);
    expect(files).toHaveLength(2);
    expect(files[0]).toHaveTextContent('src/a.ts');
    expect(within(files[0]).getByText('+1')).toBeInTheDocument();
    expect(within(files[0]).getByText('-1')).toBeInTheDocument();
    // 路径 hover 提示全路径（侧栏截断适配）
    expect(files[0].querySelector('code')).toHaveAttribute('title', 'src/a.ts');
    // 提交简表：短 sha（7 位）+ message，title 带全 sha
    const commits = within(panel).getByTestId('changes-commits');
    const sha = within(commits).getByText('abc1234');
    expect(sha).toHaveAttribute('title', 'abc1234567890');
    expect(within(commits).getByText('feat: 完整提交信息')).toBeInTheDocument();
    // 点文件展开内联高亮 diff；⛶ 打开弹窗大视图
    await user.click(within(files[0]).getByTestId('final-file-0-toggle'));
    const diff = within(files[0]).getByTestId('final-diff-0');
    expect(diff.querySelector('.diff-row-add')).toHaveTextContent('added');
    await user.click(within(files[0]).getByTestId('final-file-0-expand'));
    expect(screen.getByTestId('diff-modal')).toBeInTheDocument();
  });

  it('终态但无 diff_snapshot/commits（如取消且无产出）→ 不渲染空卡', () => {
    for (const status of ['done', 'failed', 'cancelled'] as const) {
      const { unmount } = renderPanel({
        task: taskFixture({ status, diff_snapshot: null, commits_json: null }),
        events: [ev(1, 'tool_use', { name: 'Edit', input: { file_path: 'a.ts' } })],
        liveDiff: LIVE,
      });
      expect(screen.queryByTestId('changes-panel')).toBeNull();
      unmount();
    }
  });

  it('终态仅提交（无 diff_snapshot）→ 卡片只含提交简表，计数不显示 0 文件', () => {
    renderPanel({ task: taskFixture({ status: 'done', commits_json: JSON.stringify([{ sha: 'deadbeef123', message: 'fix: y' }]) }) });
    const panel = screen.getByTestId('changes-panel');
    expect(within(panel).getByTestId('changes-final-count')).toHaveTextContent('（1 提交）');
    expect(within(panel).queryByTestId('changes-files')).toBeNull();
    expect(within(panel).getByTestId('changes-commits')).toHaveTextContent('fix: y');
  });
});
