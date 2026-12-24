import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { ImageLightbox, type LightboxImage } from '../../src/components/ImageLightbox';

/**
 * 聊天/对话图片灯箱（ImageLightbox）：T-62 全对话化后任务截图走此灯箱，
 * 但旧版无滚轮翻页（能力相比画廊灯箱回退）也无缩放。本轮接入 useLightboxView/useLightboxWheel：
 * 滚轮翻页（普通滚轮累计阈值翻页）+ 缩放（ctrl+滚轮 / ＋−按钮 / 双击 / 键盘 +−0 /
 * 双指捏合）+ 放大后拖拽平移 + 移动端左右滑动翻页。
 */

function Harness({ images, startIndex = 0 }: { images: LightboxImage[]; startIndex?: number }) {
  const [index, setIndex] = useState(startIndex);
  const [closed, setClosed] = useState(false);
  if (closed) return null;
  return <ImageLightbox images={images} index={index} onIndexChange={setIndex} onClose={() => setClosed(true)} />;
}

const IMAGES: LightboxImage[] = [
  { id: 1, url: 'blob:mock-a', alt: 'a.png' },
  { id: 2, url: 'blob:mock-b', alt: 'b.png' },
  { id: 3, url: 'blob:mock-c', alt: 'c.png' },
];

function firePointer(
  el: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  clientX: number,
  clientY: number,
  pointerId = 1,
): void {
  fireEvent(
    el,
    new PointerEvent(type, { bubbles: true, cancelable: true, pointerId, clientX, clientY, pointerType: 'touch', isPrimary: true }),
  );
}

function renderLightbox(images: LightboxImage[] = IMAGES): HTMLElement {
  render(<Harness images={images} />);
  return screen.getByTestId('image-lightbox');
}

describe('ImageLightbox 滚轮翻页与基础交互', () => {
  it('普通滚轮翻页：下滑=下一张、上滑累计达阈值回翻、横向滚轮同样翻页', () => {
    const lightbox = renderLightbox();
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('1 / 3');

    fireEvent.wheel(lightbox, { deltaY: 120 });
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('2 / 3');

    // 小幅滚动（60 < 100 阈值）不翻；两次累计 120 → 回翻
    fireEvent.wheel(lightbox, { deltaY: -60 });
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('2 / 3');
    fireEvent.wheel(lightbox, { deltaY: -60 });
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('1 / 3');

    // 触控板横向滚动（deltaX 主导）→ 下一张
    fireEvent.wheel(lightbox, { deltaX: 150 });
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('2 / 3');
  });

  it('移动端左右滑动翻页：左滑=下一张、小幅位移不翻、滑动后补发 click 不误关', () => {
    const lightbox = renderLightbox();

    firePointer(lightbox, 'pointerdown', 300, 200);
    firePointer(lightbox, 'pointerup', 100, 210);
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('2 / 3');

    // 小幅位移（20px）不翻页
    firePointer(lightbox, 'pointerdown', 200, 200);
    firePointer(lightbox, 'pointerup', 180, 205);
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('2 / 3');

    // 有位移手势后的补发 click 被抑制 → 遮罩不误关
    fireEvent.click(lightbox);
    expect(screen.getByTestId('image-lightbox')).toBeTruthy();

    // 抑制时间窗过期后正常点击可关闭（标志不残留）
    vi.useFakeTimers();
    vi.advanceTimersByTime(800);
    fireEvent.click(lightbox);
    expect(screen.queryByTestId('image-lightbox')).toBeNull();
    vi.useRealTimers();
  });

  it('键盘方向键翻页、Escape 关闭；单张图无翻页控件但保留缩放控件', async () => {
    const user = userEvent.setup();
    const lightbox = renderLightbox();
    await user.keyboard('{ArrowRight}');
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('2 / 3');
    await user.keyboard('{ArrowLeft}');
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('1 / 3');
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('image-lightbox')).toBeNull();

    const solo = renderLightbox([{ id: 9, url: 'blob:solo', alt: 'solo.png' }]);
    expect(within(solo).queryByTestId('image-lightbox-prev')).toBeNull();
    expect(within(solo).queryByTestId('image-lightbox-counter')).toBeNull();
    expect(within(solo).getByTestId('image-lightbox-zoom-in')).toBeInTheDocument();
  });
});

describe('ImageLightbox 缩放', () => {
  it('ctrl+滚轮缩放（光标锚定）；普通滚轮保持翻页语义且切图重置缩放', () => {
    const lightbox = renderLightbox();
    fireEvent.wheel(lightbox, { deltaY: -120, ctrlKey: true });
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('120%');

    // 普通滚轮 = 翻页；切图后缩放复位到 100%
    fireEvent.wheel(lightbox, { deltaY: 120 });
    expect(within(lightbox).getByTestId('image-lightbox-counter')).toHaveTextContent('2 / 3');
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('100%');

    // 100% 时 ctrl 缩小指令被下限钳制（不产生 <100%）
    fireEvent.wheel(lightbox, { deltaY: 120, ctrlKey: true });
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('100%');
  });

  it('＋/－按钮与键盘 +/−/0：步进缩放、0 复位、100% 时缩小禁用', async () => {
    const user = userEvent.setup();
    const lightbox = renderLightbox();
    expect(within(lightbox).getByTestId('image-lightbox-zoom-out')).toBeDisabled();

    await user.click(within(lightbox).getByTestId('image-lightbox-zoom-in'));
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('150%');

    fireEvent.keyDown(lightbox, { key: '+' });
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('225%');
    fireEvent.keyDown(lightbox, { key: '-' });
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('150%');
    fireEvent.keyDown(lightbox, { key: '0' });
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('100%');
  });

  it('双击放大到 250%、再双击复位；切图后缩放复位', async () => {
    const user = userEvent.setup();
    const lightbox = renderLightbox();
    await user.dblClick(within(lightbox).getByTestId('image-lightbox-current'));
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('250%');

    // 放大状态翻页 → 新图从 100% 开始
    await user.keyboard('{ArrowRight}');
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('100%');

    await user.dblClick(within(lightbox).getByTestId('image-lightbox-current'));
    await user.dblClick(within(lightbox).getByTestId('image-lightbox-current'));
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('100%');
  });

  it('放大后单指拖拽平移：图片 transform 跟随位移', async () => {
    const user = userEvent.setup();
    const lightbox = renderLightbox();
    await user.click(within(lightbox).getByTestId('image-lightbox-zoom-in'));
    const img = within(lightbox).getByTestId('image-lightbox-current');

    firePointer(lightbox, 'pointerdown', 300, 300);
    firePointer(lightbox, 'pointermove', 360, 330);
    expect(img).toHaveStyle({ transform: 'translate(60px, 30px) scale(1.5)' });
    firePointer(lightbox, 'pointerup', 360, 330);
  });

  it('双指捏合缩放：捏开 1.5 倍、捏合收回复位', () => {
    const lightbox = renderLightbox();
    firePointer(lightbox, 'pointerdown', 200, 200, 1);
    firePointer(lightbox, 'pointerdown', 300, 200, 2);
    // 两指间距 100 → 150：缩放 1.5 倍
    firePointer(lightbox, 'pointermove', 350, 200, 2);
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('150%');

    // 捏合到间距 50（<起始）→ 回到 100%
    firePointer(lightbox, 'pointermove', 250, 200, 2);
    expect(within(lightbox).getByTestId('image-lightbox-zoom-level')).toHaveTextContent('100%');
    firePointer(lightbox, 'pointerup', 250, 200, 1);
    firePointer(lightbox, 'pointerup', 250, 200, 2);
  });
});
