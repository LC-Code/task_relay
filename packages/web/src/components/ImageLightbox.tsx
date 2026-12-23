import { type ReactElement, type KeyboardEvent, useEffect, useRef } from 'react';

/**
 * 图片灯箱（复用 ArtifactsGallery 灯箱的 .lightbox 样式族——同一视觉语言）：
 * 固定定位遮罩 + 当前图 + 多图翻页（首尾循环）。Escape/点击遮罩空白关闭；
 * 焦点打开即移入 dialog（键盘事件只作用于灯箱自身，不劫持背景输入）。
 * 滑动过渡/触摸手势为画廊专属（产物浏览场景），此精简版不含——聊天缩略图放大够用。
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
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);
  if (!current) return null;
  const multi = images.length > 1;
  const step = (delta: number): void => {
    if (!multi) return;
    onIndexChange((index + delta + images.length) % images.length);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') onClose();
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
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
      onClick={(e) => {
        // 遮罩/stage 空白处点击关闭；图片本身与翻页按钮不关闭
        const target = e.target as HTMLElement;
        if (target.classList.contains('lightbox') || target.classList.contains('lightbox-stage')) onClose();
      }}
    >
      <div className="lightbox-stage">
        {multi ? (
          <button type="button" className="lightbox-arrow" data-testid={`${testId}-prev`} aria-label="上一张" onClick={() => step(-1)}>
            ‹
          </button>
        ) : null}
        <div className="lightbox-frame">
          <img key={current.id} data-testid={`${testId}-current`} role="img" src={current.url} alt={current.alt} />
        </div>
        {multi ? (
          <button type="button" className="lightbox-arrow" data-testid={`${testId}-next`} aria-label="下一张" onClick={() => step(1)}>
            ›
          </button>
        ) : null}
      </div>
      {multi ? (
        <div className="lightbox-bar">
          <span className="lightbox-counter" data-testid={`${testId}-counter`} aria-live="polite">
            {index + 1} / {images.length}
          </span>
        </div>
      ) : null}
    </div>
  );
}