import { INLINE_PREVIEW_MIMES } from '@taskrelay/shared';
import { Icon } from './Icon';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import type { ApiClient } from '../api/client';
import { formatBytes } from '../format';
import type { Artifact } from '../api/types';

/** 灯箱交互阈值：滚轮累计翻页距离(px) / 触摸横向翻页距离(px) / 触摸位移抑制 click 的斜率(px) / 抑制时间窗(ms) */
const WHEEL_STEP_PX = 100;
const SWIPE_STEP_PX = 50;
const TOUCH_SLOP_PX = 10;
const CLICK_SUPPRESS_WINDOW_MS = 700;

/**
 * 灯箱滑动过渡状态：dir = 翻页方向（1 正向/下一张、-1 反向/上一张）；
 * seq = 递增序号，强制 ghost 层换 key 重挂载以重播动画；0 = 本次打开尚未翻过页（首图无过渡）。
 */
interface SlideState {
  dir: 1 | -1;
  seq: number;
}
const INITIAL_SLIDE: SlideState = { dir: 1, seq: 0 };

export interface ArtifactsGalleryProps {
  artifacts: Artifact[];
  client: ApiClient;
  /** 区块标题（同步用作 aria-label；默认「附件」，效果图区传「效果图 · 可视化验收」） */
  title?: string;
  /** data-testid（默认 'artifacts-gallery'；效果图区传独立值避免两区并存时重名） */
  testId?: string;
  /** 分区说明（T-40，可选）：标题下一行浅色小字解释本区内容与操作方式 */
  hint?: string;
}

export function isInlineArtifact(a: Artifact): boolean {
  return (INLINE_PREVIEW_MIMES as readonly string[]).includes(a.mime_type);
}

/**
 * 产物画廊（附件/效果图共用）：inline 白名单 mime（shared INLINE_PREVIEW_MIMES）→ 缩略图+灯箱；
 * 其余一律 attachment 下载（security H4）。下载端点需 Authorization 头 → blob 取回再 objectURL。
 */
export function ArtifactsGallery({ artifacts, client, title = '附件', testId = 'artifacts-gallery', hint }: ArtifactsGalleryProps): ReactElement {
  const [urls, setUrls] = useState<Record<number, string>>({});
  const [lightboxId, setLightboxId] = useState<number | null>(null);
  // 滑动过渡：slide = 方向+序号；ghost = 滑出中的上一张（animationend 后移除）
  const [slide, setSlide] = useState<SlideState>(INITIAL_SLIDE);
  const [ghost, setGhost] = useState<{ id: number; dir: 1 | -1; seq: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    for (const a of artifacts) {
      if (!isInlineArtifact(a) || urls[a.id] !== undefined) continue;
      client
        .fetchArtifact(a.id)
        .then((blob) => {
          if (cancelled) return;
          const url = URL.createObjectURL(blob);
          setUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: url }));
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [artifacts, client, urls]);

  // 灯箱翻页：可导航序列 = inline 且预览 URL 已加载的产物（按画廊顺序），首尾循环
  const navigable = artifacts.filter((a) => isInlineArtifact(a) && urls[a.id] !== undefined);
  const currentIndex = lightboxId === null ? -1 : navigable.findIndex((a) => a.id === lightboxId);
  const current = currentIndex >= 0 ? navigable[currentIndex] : null;

  const step = (delta: number): void => {
    if (current === null || navigable.length < 2) return;
    const dir: 1 | -1 = delta > 0 ? 1 : -1;
    const seq = slide.seq + 1;
    // 滑动过渡：上一张转为 ghost 层向反方向滑出淡出，新图同向滑入（方向随滚轮/滑动/按键）
    setGhost({ id: current.id, dir, seq });
    setSlide({ dir, seq });
    const next = (currentIndex + delta + navigable.length) % navigable.length;
    setLightboxId(navigable[next].id);
  };

  // 悬挂守卫：artifacts prop 刷新使被展示产物移除时关闭灯箱，避免陈旧 id 在刷新回来后意外重开
  useEffect(() => {
    if (lightboxId !== null && current === null) setLightboxId(null);
  }, [lightboxId, current]);

  // 灯箱关闭 → 滑动过渡状态复位（无残留 ghost；再次打开时首图不带滑入动画）
  useEffect(() => {
    if (lightboxId === null) {
      setGhost(null);
      setSlide(INITIAL_SLIDE);
    }
  }, [lightboxId]);

  // 打开时焦点移入 dialog：键盘翻页/关闭事件只作用于灯箱自身，不劫持背景输入
  const lightboxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (lightboxId !== null) lightboxRef.current?.focus();
  }, [lightboxId]);

  const onLightboxKey = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') setLightboxId(null);
    else if (e.key === 'ArrowRight') {
      e.preventDefault();
      step(1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      step(-1);
    }
  };

  // PC 滚轮翻页：React 合成 wheel 是被动监听（preventDefault 无效）→ 原生 non-passive 监听；
  // 累计位移达阈值翻一页（横向滚轮 deltaX 主导同样支持），并阻止滚动穿透到灯箱背后页面
  const stepRef = useRef<(delta: number) => void>(() => undefined);
  useEffect(() => {
    stepRef.current = step;
  });
  useEffect(() => {
    if (lightboxId === null) return undefined;
    const el = lightboxRef.current;
    if (!el) return undefined;
    let accum = 0;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      accum += delta;
      if (Math.abs(accum) >= WHEEL_STEP_PX) {
        stepRef.current(accum > 0 ? 1 : -1);
        accum = 0;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [lightboxId]);

  // 移动端触摸滑动翻页：横向位移 ≥ 阈值且横向主导 → 翻页；
  // 有位移的 touchend 后短暂时间窗内抑制一次 click（滑动后浏览器可能补发 click → 防误触遮罩关闭；
  // 时间窗过期自动失效，不会吞掉之后的正常点击）
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const swipeEndRef = useRef<{ at: number; moved: boolean }>({ at: 0, moved: false });
  const onTouchStart = (e: ReactTouchEvent<HTMLDivElement>): void => {
    const t = e.touches[0];
    touchStartRef.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: ReactTouchEvent<HTMLDivElement>): void => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    const t = e.changedTouches[0];
    if (!start || !t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    swipeEndRef.current = { at: Date.now(), moved: Math.abs(dx) > TOUCH_SLOP_PX || Math.abs(dy) > TOUCH_SLOP_PX };
    if (Math.abs(dx) >= SWIPE_STEP_PX && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
  };

  const download = async (a: Artifact): Promise<void> => {
    try {
      const blob = await client.fetchArtifact(a.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = a.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      /* 下载失败：画廊保持原状（下次进入重试） */
    }
  };

  return (
    <section className="artifacts-gallery" data-testid={testId} aria-label={title}>
      <h3>
        {title}（{artifacts.length}）
      </h3>
      {hint ? <p className="field-hint">{hint}</p> : null}
      {artifacts.length === 0 ? <p className="empty">暂无附件</p> : null}
      <ul>
        {artifacts.map((a) => (
          <li key={a.id} className="artifact-item">
            {isInlineArtifact(a) ? (
              urls[a.id] !== undefined ? (
                <button
                  type="button"
                  className="artifact-thumb-btn"
                  aria-label={`预览 ${a.filename}`}
                  onClick={() => setLightboxId(a.id)}
                >
                  <img className="artifact-thumb" role="img" data-testid={`artifact-img-${a.id}`} src={urls[a.id]} alt={a.filename} />
                </button>
              ) : (
                <span className="hint">预览加载中…</span>
              )
            ) : (
              <button type="button" data-testid={`artifact-download-${a.id}`} onClick={() => void download(a)}>
                <Icon name="download" />
                {a.filename}（{formatBytes(a.size)}，下载）
              </button>
            )}
            <span className="artifact-meta">
              {a.title ? `${a.title} · ` : ''}
              {a.mime_type}
            </span>
          </li>
        ))}
      </ul>
      {current !== null ? (
        <div
          ref={lightboxRef}
          className="lightbox"
          data-testid="lightbox"
          role="dialog"
          aria-label="附件预览"
          tabIndex={-1}
          onKeyDown={onLightboxKey}
          onTouchStart={onTouchStart}
          onTouchEnd={onTouchEnd}
          onClick={(e) => {
            const swipe = swipeEndRef.current;
            if (swipe.moved && Date.now() - swipe.at < CLICK_SUPPRESS_WINDOW_MS) {
              swipe.moved = false;
              return;
            }
            // 遮罩/stage 空白处点击关闭（移动端沉浸式下 stage 占满全屏，图片上下 letterbox 区域可点关闭）；
            // 点击图片本身与翻页按钮不关闭
            const target = e.target as HTMLElement;
            if (target.classList.contains('lightbox') || target.classList.contains('lightbox-stage')) setLightboxId(null);
          }}
        >
          <div className="lightbox-stage">
            {navigable.length > 1 ? (
              <button
                type="button"
                className="lightbox-arrow"
                data-testid="lightbox-prev"
                aria-label="上一张"
                onClick={() => step(-1)}
              >
                ‹
              </button>
            ) : null}
            <div className="lightbox-frame">
              {ghost !== null && urls[ghost.id] !== undefined ? (
                <img
                  key={`ghost-${ghost.seq}`}
                  data-testid="lightbox-ghost"
                  className={`lightbox-ghost lightbox-ghost-out-${ghost.dir === 1 ? 'next' : 'prev'}`}
                  src={urls[ghost.id] as string}
                  alt=""
                  aria-hidden="true"
                  onAnimationEnd={() => setGhost(null)}
                />
              ) : null}
              <img
                key={current.id}
                data-testid="lightbox-current"
                className={slide.seq === 0 ? undefined : `lightbox-enter-${slide.dir === 1 ? 'next' : 'prev'}`}
                role="img"
                src={urls[current.id] as string}
                alt={current.filename}
              />
            </div>
            {navigable.length > 1 ? (
              <button
                type="button"
                className="lightbox-arrow"
                data-testid="lightbox-next"
                aria-label="下一张"
                onClick={() => step(1)}
              >
                ›
              </button>
            ) : null}
          </div>
          {navigable.length > 1 ? (
            <div className="lightbox-bar">
              <span className="lightbox-counter" data-testid="lightbox-counter" aria-live="polite">
                {currentIndex + 1} / {navigable.length}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}