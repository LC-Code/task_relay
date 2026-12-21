import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ArtifactsGallery } from '../../src/components/ArtifactsGallery';
import { ApiClient } from '../../src/api/client';
import { fakeApi, routeTable, type FakeRouteResult } from '../helpers/fakeApi';
import { artifact } from '../helpers/fixtures';

/**
 * 产物画廊灯箱翻页：多张 inline 图片可在灯箱内上一张/下一张（按钮+键盘方向键+滚轮+触摸滑动），
 * 带页码指示（x / n），首尾循环；非 inline 产物不参与翻页；单张时不显示翻页控件。
 * 关闭按钮已移除（冗余）：遮罩点击 / Esc 关闭；滑动位移不触发误关闭。
 */

const pngResponse = (): FakeRouteResult => ({
  raw: new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
});

/**
 * jsdom 无 Touch 构造器（TouchEvent 构造校验会拒绝普通对象）：
 * 手动构造带坐标的通用 touch 事件，React 合成事件从 touches/changedTouches 读取。
 */
function fireTouch(el: HTMLElement, type: 'touchstart' | 'touchend', clientX: number, clientY: number): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const touch = { identifier: 0, target: el, clientX, clientY };
  Object.assign(event, type === 'touchstart' ? { touches: [touch] } : { touches: [], changedTouches: [touch] });
  fireEvent(el, event);
}

function renderGallery(arts: ReturnType<typeof artifact>[]): void {
  const routes: Record<string, FakeRouteResult> = {};
  for (const a of arts) routes[`GET /api/artifacts/${a.id}`] = pngResponse();
  fakeApi(routeTable(routes));
  render(<ArtifactsGallery artifacts={arts} client={new ApiClient()} />);
}

async function openLightboxAt(filename: string): Promise<HTMLElement> {
  await screen.findByAltText(filename);
  const user = userEvent.setup();
  await user.click(screen.getAllByAltText(filename)[0] as HTMLElement);
  return screen.getByTestId('lightbox');
}

describe('ArtifactsGallery 灯箱翻页', () => {
  it('多张 inline 图 → 下一张/上一张按钮 + 页码指示，首尾循环', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 1, filename: 'a.png' }),
      artifact({ id: 2, filename: 'b.png' }),
      artifact({ id: 3, filename: 'c.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');
    expect(within(lightbox).getByAltText('a.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 3');

    await user.click(within(lightbox).getByTestId('lightbox-next'));
    expect(within(lightbox).getByAltText('b.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 3');

    // 上一张 ×2：2 → 1 → 循环到 3
    await user.click(within(lightbox).getByTestId('lightbox-prev'));
    await user.click(within(lightbox).getByTestId('lightbox-prev'));
    expect(within(lightbox).getByAltText('c.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('3 / 3');

    // 末尾再下一张 → 循环回第 1 张
    await user.click(within(lightbox).getByTestId('lightbox-next'));
    expect(within(lightbox).getByAltText('a.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 3');
  });

  it('键盘方向键翻页，Escape 关闭灯箱', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 4, filename: 'x.png' }),
      artifact({ id: 5, filename: 'y.png' }),
    ]);
    const lightbox = await openLightboxAt('x.png');
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 2');

    await user.keyboard('{ArrowRight}');
    expect(within(lightbox).getByAltText('y.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');

    await user.keyboard('{ArrowLeft}');
    expect(within(lightbox).getByAltText('x.png')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('单张 inline 图 → 灯箱不显示翻页控件、页码与关闭按钮，Esc 关闭', async () => {
    const user = userEvent.setup();
    renderGallery([artifact({ id: 6, filename: 'solo.png' })]);
    const lightbox = await openLightboxAt('solo.png');
    expect(within(lightbox).queryByTestId('lightbox-prev')).toBeNull();
    expect(within(lightbox).queryByTestId('lightbox-next')).toBeNull();
    expect(within(lightbox).queryByTestId('lightbox-counter')).toBeNull();
    expect(within(lightbox).queryByRole('button', { name: '关闭' })).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('PC 滚轮翻页：下滑=下一张、上滑=上一张，小幅滚动累计到阈值才翻，横向滚轮同样翻页', async () => {
    renderGallery([
      artifact({ id: 1, filename: 'a.png' }),
      artifact({ id: 2, filename: 'b.png' }),
      artifact({ id: 3, filename: 'c.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');

    fireEvent.wheel(lightbox, { deltaY: 120 });
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 3');

    // 小幅滚动（60px < 100px 阈值）不翻页；两次累计 120px 后回翻上一张
    fireEvent.wheel(lightbox, { deltaY: -60 });
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 3');
    fireEvent.wheel(lightbox, { deltaY: -60 });
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 3');

    // 横向滚轮（触控板左右滑动）：deltaX 主导 → 下一张
    fireEvent.wheel(lightbox, { deltaX: 150 });
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 3');
  });

  it('移动端左右滑动翻页：左滑=下一张、右滑=上一张，小幅移动不翻页且不误触遮罩关闭', async () => {
    renderGallery([
      artifact({ id: 4, filename: 'x.png' }),
      artifact({ id: 5, filename: 'y.png' }),
    ]);
    const lightbox = await openLightboxAt('x.png');

    // 左滑（x 减小 ≥ 50px 且横向主导）→ 下一张
    fireTouch(lightbox, 'touchstart', 300, 200);
    fireTouch(lightbox, 'touchend', 100, 210);
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');

    // 小幅移动（20px < 50px 阈值）→ 不翻页
    fireTouch(lightbox, 'touchstart', 200, 200);
    fireTouch(lightbox, 'touchend', 180, 205);
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');

    // 右滑 → 上一张
    fireTouch(lightbox, 'touchstart', 100, 200);
    fireTouch(lightbox, 'touchend', 320, 190);
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 2');

    // 滑动后的 click 被抑制 → 遮罩不误关（滑动位移 > slop 后时间窗内抑制一次 click）
    fireEvent.click(lightbox);
    expect(screen.getByTestId('lightbox')).toBeTruthy();

    // 时间窗过期后的正常点击不被抑制 → 可关闭（防标志残留吞掉后续点击）
    vi.useFakeTimers();
    vi.advanceTimersByTime(800);
    fireEvent.click(lightbox);
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('点击灯箱遮罩空白处关闭', async () => {
    renderGallery([artifact({ id: 10, filename: 'a.png' })]);
    const lightbox = await openLightboxAt('a.png');
    fireEvent.click(lightbox);
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('被展示产物从 props 移除 → 灯箱关闭，刷新恢复后不自动重开', async () => {
    const a = artifact({ id: 11, filename: 'a.png' });
    const b = artifact({ id: 12, filename: 'b.png' });
    fakeApi(
      routeTable({
        [`GET /api/artifacts/${a.id}`]: pngResponse(),
        [`GET /api/artifacts/${b.id}`]: pngResponse(),
      }),
    );
    const client = new ApiClient();
    const { rerender } = render(<ArtifactsGallery artifacts={[a, b]} client={client} />);
    await openLightboxAt('a.png');
    expect(screen.getByTestId('lightbox')).toBeTruthy();

    rerender(<ArtifactsGallery artifacts={[b]} client={client} />);
    await waitFor(() => expect(screen.queryByTestId('lightbox')).toBeNull());

    rerender(<ArtifactsGallery artifacts={[a, b]} client={client} />);
    await waitFor(() => expect(screen.queryByTestId('lightbox')).toBeNull());
  });

  it('缩略图键盘可达：Tab 聚焦 + Enter 打开灯箱', async () => {
    const user = userEvent.setup();
    renderGallery([artifact({ id: 13, filename: 'k.png' })]);
    await screen.findByAltText('k.png');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('lightbox')).toBeTruthy();
  });

  it('正向翻页滑动过渡：ghost 向左滑出、新图自右滑入，animation 结束后 ghost 移除', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 21, filename: 'a.png' }),
      artifact({ id: 22, filename: 'b.png' }),
      artifact({ id: 23, filename: 'c.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');
    // 首次打开无过渡 ghost
    expect(within(lightbox).queryByTestId('lightbox-ghost')).toBeNull();

    await user.click(within(lightbox).getByTestId('lightbox-next'));
    const ghost = within(lightbox).getByTestId('lightbox-ghost');
    expect(ghost).toHaveClass('lightbox-ghost-out-next');
    expect(ghost).toHaveAttribute('aria-hidden', 'true');
    const current = within(lightbox).getByTestId('lightbox-current');
    expect(current).toHaveClass('lightbox-enter-next');
    expect(current).toHaveAttribute('alt', 'b.png');

    // 滑出动画结束 → ghost 层移除（不残留遮挡）
    fireEvent.animationEnd(ghost);
    expect(within(lightbox).queryByTestId('lightbox-ghost')).toBeNull();
  });

  it('反向翻页滑动方向相反：ghost 向右滑出、新图自左滑入', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 24, filename: 'a.png' }),
      artifact({ id: 25, filename: 'b.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');
    await user.click(within(lightbox).getByTestId('lightbox-next'));
    await user.click(within(lightbox).getByTestId('lightbox-prev'));
    expect(within(lightbox).getByTestId('lightbox-ghost')).toHaveClass('lightbox-ghost-out-prev');
    expect(within(lightbox).getByTestId('lightbox-current')).toHaveClass('lightbox-enter-prev');
    expect(within(lightbox).getByTestId('lightbox-current')).toHaveAttribute('alt', 'a.png');
  });

  it('滚轮与触摸滑动翻页同样触发滑动过渡（方向随滚动/滑动方向）', async () => {
    renderGallery([
      artifact({ id: 26, filename: 'a.png' }),
      artifact({ id: 27, filename: 'b.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');

    // 滚轮下滑 → 下一张：正向过渡
    fireEvent.wheel(lightbox, { deltaY: 120 });
    expect(within(lightbox).getByTestId('lightbox-ghost')).toHaveClass('lightbox-ghost-out-next');
    expect(within(lightbox).getByTestId('lightbox-current')).toHaveClass('lightbox-enter-next');

    // 右滑（dx>0）→ 上一张：反向过渡
    fireTouch(lightbox, 'touchstart', 100, 200);
    fireTouch(lightbox, 'touchend', 320, 210);
    expect(within(lightbox).getByTestId('lightbox-ghost')).toHaveClass('lightbox-ghost-out-prev');
    expect(within(lightbox).getByTestId('lightbox-current')).toHaveClass('lightbox-enter-prev');
  });

  it('关闭再打开灯箱 → 滑动状态复位：无残留 ghost、首图不带滑入动画', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 28, filename: 'a.png' }),
      artifact({ id: 29, filename: 'b.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');
    await user.click(within(lightbox).getByTestId('lightbox-next'));
    expect(within(lightbox).getByTestId('lightbox-ghost')).toBeTruthy();

    await user.keyboard('{Escape}');
    const reopened = await openLightboxAt('a.png');
    expect(within(reopened).queryByTestId('lightbox-ghost')).toBeNull();
    const current = within(reopened).getByTestId('lightbox-current');
    expect(current).not.toHaveClass('lightbox-enter-next');
    expect(current).not.toHaveClass('lightbox-enter-prev');
  });

  it('非 inline 产物（pdf）不参与翻页', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 7, filename: 'p.png', mime_type: 'image/png' }),
      artifact({ id: 8, filename: 'doc.pdf', kind: 'document', mime_type: 'application/pdf' }),
      artifact({ id: 9, filename: 'q.png', mime_type: 'image/png' }),
    ]);
    const lightbox = await openLightboxAt('p.png');
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 2');
    await user.click(within(lightbox).getByTestId('lightbox-next'));
    expect(within(lightbox).getByAltText('q.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');
  });
});