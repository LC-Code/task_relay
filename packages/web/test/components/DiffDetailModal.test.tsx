/**
 * DiffDetailModal 单元面（T-98「变更详情」弹窗）：打开即按需拉取 /diff 全文（打开前零请求）+
 * 打开期间 10s 轮询实时（与 agent 上行节流对齐）/ 关闭·卸载即停轮询 / 文件锚点导航激活态 /
 * 截断标注 / 空内容与拉取失败降级（轮询不中断，下周期自动重试）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiffDetailModal } from '../../src/components/DiffDetailModal';
import { ApiClient } from '../../src/api/client';
import { fakeApi, routeTable, type FakeCall } from '../helpers/fakeApi';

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

function renderModal(body: unknown = { diff: DIFF_FULL, truncated: false, updated_at: '2026-12-26T08:00:00.000Z' }) {
  const api = fakeApi(routeTable({ 'GET /api/tasks/T-9/diff': { body } }));
  const onClose = vi.fn();
  const view = render(<DiffDetailModal publicId="T-9" client={new ApiClient()} onClose={onClose} />);
  return { ...view, calls: api.calls, onClose };
}

function diffCalls(calls: FakeCall[]): number {
  return calls.filter((c) => c.path === '/api/tasks/T-9/diff').length;
}

describe('DiffDetailModal（T-98 变更详情弹窗）', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('打开即拉全文：左文件锚点导航 + 右逐文件 diff 全文；标题携任务编号', async () => {
    const { calls } = renderModal();
    const modal = await screen.findByTestId('diff-detail-modal');
    expect(within(modal).getByText('变更详情 · T-9')).toBeInTheDocument();
    const nav = within(modal).getByTestId('diff-detail-nav');
    expect(within(nav).getByTestId('diff-detail-nav-0')).toHaveTextContent('src/a.ts');
    expect(within(nav).getByTestId('diff-detail-nav-0')).toHaveTextContent('+1');
    expect(within(nav).getByTestId('diff-detail-nav-1')).toHaveTextContent('src/b.ts');
    // 正文逐文件 GitHub 式渲染（增/删行着色）
    expect(within(modal).getByTestId('diff-detail-view-0').querySelector('.diff-row-add')).toHaveTextContent('added');
    expect(within(modal).getByTestId('diff-detail-view-1').querySelector('.diff-row-add')).toHaveTextContent('new');
    expect(diffCalls(calls)).toBe(1);
  });

  it('锚点导航：点击定位文件并高亮激活态', async () => {
    const user = userEvent.setup();
    renderModal();
    await screen.findByTestId('diff-detail-modal');
    await user.click(screen.getByTestId('diff-detail-nav-1'));
    expect(screen.getByTestId('diff-detail-nav-1')).toHaveClass('is-active');
    expect(screen.getByTestId('diff-detail-nav-0')).not.toHaveClass('is-active');
    // jsdom 无 scrollIntoView：可选调用自动跳过（不抛错即定位逻辑安全）
  });

  it('截断标注显示于正文区顶部（truncated=true）', async () => {
    renderModal({ diff: DIFF_FULL, truncated: true, updated_at: null });
    const modal = await screen.findByTestId('diff-detail-modal');
    expect(within(modal).getByTestId('diff-modal-truncated')).toHaveTextContent('截断');
  });

  it('空内容（执行中尚无快照）→ 空态提示，不崩溃', async () => {
    renderModal({ diff: '', truncated: false, updated_at: null });
    const modal = await screen.findByTestId('diff-detail-modal');
    expect(within(modal).getByTestId('diff-detail-empty')).toHaveTextContent('暂无 diff 内容');
    expect(within(modal).queryByTestId('diff-detail-nav-0')).toBeNull();
  });

  it('拉取失败 → 错误提示（轮询不中断，下一周期自动重试）', async () => {
    vi.useFakeTimers();
    const api = fakeApi(routeTable({ 'GET /api/tasks/T-9/diff': { status: 500, body: { error: 'boom' } } }));
    render(<DiffDetailModal publicId="T-9" client={new ApiClient()} onClose={vi.fn()} />);
    // fetch→setState 跨多跳 await，单次 advance(0) 偶发冲刷不足 → 有界推进直至错误态渲染
    // （每次推进 ≤1ms，远低于 10s 轮询间隔，不会污染下方「下一周期重试」的调用计数断言）
    for (let i = 0; i < 20 && !screen.queryByTestId('diff-detail-error'); i += 1) {
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(screen.getByTestId('diff-detail-error')).toHaveTextContent('拉取失败');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(diffCalls(api.calls)).toBe(2);
  });

  it('打开期间 10s 轮询实时；Esc 关闭 + 卸载即停轮询', async () => {
    vi.useFakeTimers();
    const { calls, onClose, unmount } = renderModal();
    await vi.advanceTimersByTimeAsync(0);
    expect(diffCalls(calls)).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(diffCalls(calls)).toBe(2);
    // Esc 关闭（回调由父组件卸载承载）
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(diffCalls(calls)).toBe(2);
  });
});
