import { type ReactElement, type KeyboardEvent, useEffect, useRef } from 'react';
import { LIGHTBOX_MAX_SCALE, useLightboxView, useLightboxWheel } from '../hooks/useLightboxView';

/**
 * 图片灯箱（复用 ArtifactsGallery 灯箱的 .lightbox 样式族——同一视觉语言）：
 * 固定定位遮罩 + 当前图 + 多图翻页（首尾循环）。Escape/点击遮罩空白关闭；
 * 焦点打开即移入 dialog（键盘事件只作用于灯箱自身，不劫持背景输入）。
 * 视图交互与画廊灯箱共用 useLightboxView/useLightboxWheel：
 * 滚轮翻页、ctrl+滚轮/双击/按钮/双指捏合缩放、放大后拖拽平移、移动端左右滑动翻页。
 */

export interface LightboxImage {
  /** 稳定 key（同一会话内唯一即可） */
  id: number;
  url: string;
  alt: string;
}

export interface ImageLightboxProps {
  images: LightboxImage[];
  /** 当前图下标（调用方持有状态，翻页回调换） */
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  /** data-testid（默认 'image-lightbox'；聊天面板传独立值避免与其他灯箱重名） */
  testId?: string;
  /** aria-label（默认「图片预览」） */
  label?: string;
}

export function ImageLightbox({ images, index, onIndexChange, onClose, testId = 'image-lightbox', label = '图片预览' }: ImageLightboxProps): ReactElement | null {
  const current = images[index];
  const dialogRef = useRef<HTMLDivElement>(null);
  // 翻页步进（hooks 之前定义：early return 后键盘/按钮共用）
  const step = (delta: number): void => {
    if (images.length > 1) onIndexChange((index + delta + images.length) % images.length);
  };
  const view = useLightboxView(dialogRef, current?.id ?? null, step);
  useLightboxWheel(dialogRef, current !== undefined, {
    onStep: step,
    onZoomAt: (anchor, factor) => view.zoomBy(factor, anchor),
  });
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);
  if (!current) return null;
  const multi = images.length > 1;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') onClose();
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === '+' || e.key === '=') view.zoomStep(1);
    else if (e.key === '-') view.zoomStep(-1);
    else if (e.key === '0') view.reset();
  };
  return (
    <div
      ref={dialogRef}
      className="lightbox"
      data-testid={testId}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      {...view.rootProps}
      onClick={(e) => {
        // 手势位移后的补发 click 不关闭（滑动翻页/平移防误触）
        if (view.consumeMovedClick()) return;
        // 遮罩/stage 空白处点击关闭；图片本身与按钮不关闭（命中测试防 pointer capture 重定向）
        if (view.isBackdropClick(e)) onClose();
      }}
    >
      <div className="lightbox-stage">
        {multi ? (
          <button type="button" className="lightbox-arrow" data-testid={`${testId}-prev`} aria-label="上一张" onClick={() => step(-1)}>
            ‹
          </button>
        ) : null}
        <div className="lightbox-frame">
          <img key={current.id} data-testid={`${testId}-current`} role="img" src={current.url} alt={current.alt} {...view.imgProps} />
        </div>
        {multi ? (
          <button type="button" className="lightbox-arrow" data-testid={`${testId}-next`} aria-label="下一张" onClick={() => step(1)}>
            ›
          </button>
        ) : null}
      </div>
      <div className="lightbox-bar">
        {multi ? (
          <span className="lightbox-counter" data-testid={`${testId}-counter`} aria-live="polite">
            {index + 1} / {images.length}
          </span>
        ) : null}
        <div className="lightbox-zoom">
          <button
            type="button"
            className="lightbox-zoom-btn"
            data-testid={`${testId}-zoom-out`}
            aria-label="缩小"
            disabled={view.scale <= 1}
            onClick={() => view.zoomStep(-1)}
          >
            −
          </button>
          <button
            type="button"
            className="lightbox-zoom-level"
            data-testid={`${testId}-zoom-level`}
            aria-label={`缩放 ${Math.round(view.scale * 100)}%，点击恢复 100%`}
            onClick={() => view.reset()}
          >
            {Math.round(view.scale * 100)}%
          </button>
          <button
            type="button"
            className="lightbox-zoom-btn"
            data-testid={`${testId}-zoom-in`}
            aria-label="放大"
            disabled={view.scale >= LIGHTBOX_MAX_SCALE}
            onClick={() => view.zoomStep(1)}
          >
            ＋
          </button>
        </div>
      </div>
    </div>
  );
}
