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
 * 缩放（useLightboxView）：ctrl+滚轮 / ＋−按钮 / 双击 / 键盘 +−0；放大后拖拽平移、双指捏合。
 */

const pngResponse = (): FakeRouteResult => ({
  raw: new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
});

/**
 * 灯箱手势走 Pointer Events（jsdom 27 支持 PointerEvent 构造器）：
 * 按下/抬起各发一次带坐标的 pointer 事件（React 合成事件读 clientX/Y 与 pointerId）。
 */
function firePointer(
  el: HTMLElement,
  type: 'pointerdown' | 'pointerup',
  clientX: number,
  clientY: number,
  pointerId = 1,
): void {
  fireEvent(
    el,
    new PointerEvent(type, { bubbles: true, cancelable: true, pointerId, clientX, clientY, pointerType: 'touch', isPrimary: true }),
  );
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
    firePointer(lightbox, 'pointerdown', 300, 200);
    firePointer(lightbox, 'pointerup', 100, 210);
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');

    // 小幅移动（20px < 50px 阈值）→ 不翻页
    firePointer(lightbox, 'pointerdown', 200, 200);
    firePointer(lightbox, 'pointerup', 180, 205);
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');

    // 右滑 → 上一张
    firePointer(lightbox, 'pointerdown', 100, 200);
    firePointer(lightbox, 'pointerup', 320, 190);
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
    firePointer(lightbox, 'pointerdown', 100, 200);
    firePointer(lightbox, 'pointerup', 320, 210);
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

describe('ArtifactsGallery 灯箱缩放', () => {
  it('ctrl+滚轮以光标为锚缩放；普通滚轮仍翻页', async () => {
    renderGallery([
      artifact({ id: 31, filename: 'a.png' }),
      artifact({ id: 32, filename: 'b.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');

    // ctrl+滚轮上滑（deltaY<0）→ 放大 120%；不翻页
    fireEvent.wheel(lightbox, { deltaY: -120, ctrlKey: true });
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('120%');
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 2');

    // ctrl+滚轮下滑 → 缩回 100%
    fireEvent.wheel(lightbox, { deltaY: 120, ctrlKey: true });
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('100%');

    // 普通滚轮（无 ctrl）维持原有翻页语义
    fireEvent.wheel(lightbox, { deltaY: 120 });
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('100%');
  });

  it('＋/－按钮与比例按钮：放大→比例>100%、点比例恢复 100%、100% 时缩小按钮禁用', async () => {
    const user = userEvent.setup();
    renderGallery([artifact({ id: 33, filename: 'solo.png' })]);
    const lightbox = await openLightboxAt('solo.png');

    expect(within(lightbox).getByTestId('lightbox-zoom-out')).toBeDisabled();
    await user.click(within(lightbox).getByTestId('lightbox-zoom-in'));
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('150%');
    expect(within(lightbox).getByTestId('lightbox-zoom-out')).toBeEnabled();

    await user.click(within(lightbox).getByTestId('lightbox-zoom-out'));
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('100%');

    await user.click(within(lightbox).getByTestId('lightbox-zoom-in'));
    await user.click(within(lightbox).getByTestId('lightbox-zoom-level'));
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('100%');
  });

  it('双击放大/再双击复位；翻页后缩放复位', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 34, filename: 'a.png' }),
      artifact({ id: 35, filename: 'b.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');

    await user.dblClick(within(lightbox).getByTestId('lightbox-current'));
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('250%');

    // 放大后翻页（键盘 →）→ 新图从 100% 开始
    await user.keyboard('{ArrowRight}');
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('100%');

    await user.dblClick(within(lightbox).getByTestId('lightbox-current'));
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('250%');
    await user.dblClick(within(lightbox).getByTestId('lightbox-current'));
    expect(within(lightbox).getByTestId('lightbox-zoom-level')).toHaveTextContent('100%');
  });
});
describe('ArtifactsGallery SVG 附件预览与统一缩略图（T-82）', () => {
  const SVG_OK = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#38bdf8"/></svg>';
  const SVG_EVIL = '<svg xmlns="http://www.w3.org/2000/svg" onload="window.__xss=1"><script>window.__xss=2</script><rect/></svg>';

  function svgResponse(text: string): FakeRouteResult {
    return { raw: new Response(text, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } }) };
  }

  /** svg 画廊渲染：按 id 注入 svg 内容路由（缺省全部 SVG_OK；png 用 renderGallery，svg 用本函数） */
  function renderSvgGallery(arts: ReturnType<typeof artifact>[], contentById: Record<number, string> = {}): void {
    const routes: Record<string, FakeRouteResult> = {};
    for (const a of arts) {
      routes[`GET /api/artifacts/${a.id}`] = a.mime_type === 'image/svg+xml' ? svgResponse(contentById[a.id] ?? SVG_OK) : pngResponse();
    }
    fakeApi(routeTable(routes));
    render(<ArtifactsGallery artifacts={arts} client={new ApiClient()} />);
  }

  it('净化通过的 svg 附件 → data-URI 缩略图（非 blob）+ 进灯箱；验收样例徽章挂卡片', async () => {
    renderSvgGallery([
      artifact({ id: 41, filename: 'final-12.svg', mime_type: 'image/svg+xml', kind: 'screenshot' }),
      artifact({ id: 42, filename: 'svg-9.svg', mime_type: 'image/svg+xml', kind: 'screenshot' }),
    ]);
    const thumb = await screen.findByAltText('final-12.svg');
    // svg 走净化 data-URI（与聊天围栏同管线），非 blob objectURL
    expect(thumb).toHaveAttribute('src', `data:image/svg+xml;charset=utf-8,${encodeURIComponent(SVG_OK)}`);
    expect(screen.getByAltText('svg-9.svg')).toHaveAttribute('src', expect.stringContaining('data:image/svg+xml'));
    // 定稿徽章挂卡片；草稿无徽章；净化通过不再回落下载按钮
    expect(screen.getByTestId('artifact-acceptance-41').textContent).toBe('验收样例');
    expect(screen.queryByTestId('artifact-acceptance-42')).toBeNull();
    expect(screen.queryByTestId('artifact-download-41')).toBeNull();
    expect(screen.queryByTestId('artifact-download-42')).toBeNull();
  });

  it('降级旧定稿（old-final-*.svg）→ 侧边栏全量展示可预览、但不挂验收徽章', async () => {
    renderSvgGallery([
      artifact({ id: 47, filename: 'old-final-5.svg', mime_type: 'image/svg+xml', kind: 'screenshot' }),
      artifact({ id: 48, filename: 'final-6.svg', mime_type: 'image/svg+xml', kind: 'screenshot' }),
    ]);
    // 全量展示供人回溯：旧定稿照常渲染预览
    const old = await screen.findByAltText('old-final-5.svg');
    expect(old).toHaveAttribute('src', expect.stringContaining('data:image/svg+xml'));
    // 验收徽章只标当前定稿（文件名约定单一事实源）
    expect(screen.queryByTestId('artifact-acceptance-47')).toBeNull();
    expect(screen.getByTestId('artifact-acceptance-48').textContent).toBe('验收样例');
  });

  it('恶意 svg（含 <script>）→ 净化拒收回落下载按钮，不渲染 <img>、不进灯箱序列', async () => {
    renderSvgGallery(
      [
        artifact({ id: 43, filename: 'evil.svg', mime_type: 'image/svg+xml', kind: 'other' }),
        artifact({ id: 44, filename: 'a.png', mime_type: 'image/png', kind: 'screenshot' }),
      ],
      { 43: SVG_EVIL },
    );
    // 初始为加载占位 → 净化失败后回落下载态
    const dl = await screen.findByTestId('artifact-download-43');
    expect(dl).toBeInTheDocument();
    expect(screen.queryByTestId('artifact-img-43')).toBeNull();
    expect(screen.queryByTestId('artifact-acceptance-43')).toBeNull();
    // 位图不受影响正常预览；灯箱可导航序列只含位图（svg 净化失败无 URL 自动排除——
    // 单张无翻页控件/页码，既有行为）
    await screen.findByAltText('a.png');
    const user = userEvent.setup();
    await user.click(screen.getAllByAltText('a.png')[0] as HTMLElement);
    expect(within(screen.getByTestId('lightbox')).getByAltText('a.png')).toBeInTheDocument();
    expect(within(screen.getByTestId('lightbox')).queryByTestId('lightbox-counter')).toBeNull();
  });

  it('灯箱内 svg 与位图混排翻页；验收样例 svg 在灯箱 bar 挂徽章，位图不挂', async () => {
    const user = userEvent.setup();
    renderSvgGallery([
      artifact({ id: 45, filename: 'a.png', mime_type: 'image/png', kind: 'screenshot' }),
      artifact({ id: 46, filename: 'final-7.svg', mime_type: 'image/svg+xml', kind: 'screenshot' }),
      artifact({ id: 47, filename: 'b.png', mime_type: 'image/png', kind: 'screenshot' }),
    ], {});
    await screen.findByAltText('final-7.svg'); // 先等 svg 预览 URL 加载完，灯箱序列才是 3 张
    const lightbox = await openLightboxAt('a.png');
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 3');
    expect(within(lightbox).queryByTestId('lightbox-acceptance-badge')).toBeNull();

    // → 翻到验收样例 svg：data-URI 源 + bar 徽章 + svg 显式定尺寸类（viewBox-only svg 防塌 0）
    await user.click(within(lightbox).getByTestId('lightbox-next'));
    const svgImg = within(lightbox).getByAltText('final-7.svg');
    expect(svgImg).toHaveAttribute('src', expect.stringContaining('data:image/svg+xml'));
    expect(svgImg).toHaveClass('lightbox-img-svg');
    expect(within(lightbox).getByTestId('lightbox-acceptance-badge').textContent).toBe('验收样例');

    // → 位图：徽章消失、svg 类不挂
    await user.click(within(lightbox).getByTestId('lightbox-next'));
    expect(within(lightbox).getByAltText('b.png')).toBeInTheDocument();
    expect(within(lightbox).getByAltText('b.png')).not.toHaveClass('lightbox-img-svg');
    expect(within(lightbox).queryByTestId('lightbox-acceptance-badge')).toBeNull();

    // ← 从位图回到 svg（循环序列）：徽章随当前图恢复
    await user.click(within(lightbox).getByTestId('lightbox-prev'));
    expect(within(lightbox).getByTestId('lightbox-acceptance-badge')).toBeInTheDocument();
  });
});
