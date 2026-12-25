import { INLINE_PREVIEW_MIMES, isAcceptanceSvgFilename, SVG_MIME } from '@taskrelay/shared';
import { Icon } from './Icon';
import { svgFenceDataUri } from './Markdown';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react';
import { LIGHTBOX_MAX_SCALE, useLightboxView, useLightboxWheel } from '../hooks/useLightboxView';
import type { ApiClient } from '../api/client';
import { formatBytes } from '../format';
import type { Artifact } from '../api/types';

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
 * 画廊可预览产物 = inline 白名单位图 + SVG 附件（T-82）：SVG 走「取文本 → sanitizeSvgDocument
 * 净化 → data-URI <img>」管线（安全静态模式：脚本不执行、DOM 零 <svg> 节点，与聊天 ```svg
 * 围栏同源净化，复用 Markdown.svgFenceDataUri）；净化失败（非 <svg> 根 / 含 <script> / 超长）
 * 回落 attachment 下载态。仅画廊内部使用——位图分区判定（TaskDetailPage）与对话图预览
 * （TaskConversation）不受影响。
 */
function isGalleryPreviewArtifact(a: Artifact): boolean {
  return isInlineArtifact(a) || a.mime_type === SVG_MIME;
}

/** 验收样例附件（需求沟通 ```svg final 定稿线框转存）：hub 转存文件名约定识别
 *  （final-<消息id>.svg + mime=svg；shared svg.ts 单一事实源）。卡片与灯箱均加徽章
 *  标记验收基线；预览与其他 svg 同管线（净化 → data-URI）。 */
export function isAcceptanceSvgArtifact(a: Artifact): boolean {
  return a.mime_type === SVG_MIME && isAcceptanceSvgFilename(a.filename);
}

/**
 * 产物画廊（附件/效果图共用）：inline 白名单位图（shared INLINE_PREVIEW_MIMES）→ blob
 * objectURL 缩略图+灯箱；SVG 附件（T-82）→ 净化后 data-URI 缩略图+灯箱（净化失败回落
 * attachment 下载）。下载端点需 Authorization 头 → blob 取回再 objectURL。
 */
export function ArtifactsGallery({ artifacts, client, title = '附件', testId = 'artifacts-gallery', hint }: ArtifactsGalleryProps): ReactElement {
  const [urls, setUrls] = useState<Record<number, string>>({});
  // SVG 净化失败集合（T-82）：非 <svg> 根 / 含 <script> / 超长 → 回落下载态，不再重试取回
  const [svgRejected, setSvgRejected] = useState<Record<number, true>>({});
  const [lightboxId, setLightboxId] = useState<number | null>(null);
  // 滑动过渡：slide = 方向+序号；ghost = 滑出中的上一张（animationend 后移除）
  const [slide, setSlide] = useState<SlideState>(INITIAL_SLIDE);
  const [ghost, setGhost] = useState<{ id: number; dir: 1 | -1; seq: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    for (const a of artifacts) {
      if (!isGalleryPreviewArtifact(a) || urls[a.id] !== undefined || svgRejected[a.id]) continue;
      client
        .fetchArtifact(a.id)
        .then(async (blob) => {
          if (cancelled) return;
          if (a.mime_type === SVG_MIME) {
            // SVG：文本取回 → 净化（shared 同源规则）→ data-URI（安全静态模式 <img>）；
            // 净化失败 → 记入 rejected，卡片回落下载态、不渲染不重试
            const uri = svgFenceDataUri(await blob.text());
            if (uri === null) {
              setSvgRejected((prev) => (prev[a.id] ? prev : { ...prev, [a.id]: true }));
              return;
            }
            setUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: uri }));
            return;
          }
          const url = URL.createObjectURL(blob);
          setUrls((prev) => (prev[a.id] !== undefined ? prev : { ...prev, [a.id]: url }));
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [artifacts, client, urls, svgRejected]);

  // 灯箱翻页：可导航序列 = 可预览且预览 URL 已加载的产物（按画廊顺序；svg 净化失败无 URL
  // 自动排除），位图与 SVG 混排，首尾循环
  const navigable = artifacts.filter((a) => isGalleryPreviewArtifact(a) && urls[a.id] !== undefined);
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
    } else if (e.key === '+' || e.key === '=') {
      view.zoomStep(1);
    } else if (e.key === '-') {
      view.zoomStep(-1);
    } else if (e.key === '0') {
      view.reset();
    }
  };

  // 灯箱视图交互（缩放/平移/捏合/滑动翻页）与滚轮（翻页 + ctrl 缩放）：与 ImageLightbox 共用钩子。
  // resetKey 含关闭态（null）→ 关灯箱后缩放复位，重开从 100% 开始
  const view = useLightboxView(lightboxRef, lightboxId, (dir) => step(dir));
  useLightboxWheel(lightboxRef, lightboxId !== null, {
    onStep: (dir) => step(dir),
    onZoomAt: (anchor, factor) => view.zoomBy(factor, anchor),
  });

  // 缩放激活 → 清除滑动过渡态：enter-* 动画 fill both 会一直覆盖内联 transform，
  // 放大视图必须接管图片视觉（seq 归零后不再带 enter 类）
  useEffect(() => {
    if (view.scale > 1) setSlide((s) => (s.seq === 0 ? s : INITIAL_SLIDE));
  }, [view.scale]);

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
            {isAcceptanceSvgArtifact(a) ? (
              <span className="artifact-acceptance-badge" data-testid={`artifact-acceptance-${a.id}`}>
                验收样例
              </span>
            ) : null}
            {isGalleryPreviewArtifact(a) && !svgRejected[a.id] ? (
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
                <span className="artifact-thumb-loading hint">预览加载中…</span>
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
          {...view.rootProps}
          onClick={(e) => {
            // 手势位移后的补发 click 不关闭（滑动翻页/捏合/平移防误触）
            if (view.consumeMovedClick()) return;
            // 遮罩/stage 空白处点击关闭（移动端沉浸式下 stage 占满全屏，图片上下 letterbox 区域可点关闭）；
            // 点击图片本身与按钮不关闭（命中测试防 pointer capture 重定向）
            if (view.isBackdropClick(e)) setLightboxId(null);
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
                  className={
                    `lightbox-ghost lightbox-ghost-out-${ghost.dir === 1 ? 'next' : 'prev'}` +
                    (navigable.find((a) => a.id === ghost.id)?.mime_type === SVG_MIME ? ' lightbox-img-svg' : '')
                  }
                  src={urls[ghost.id] as string}
                  alt=""
                  aria-hidden="true"
                  onAnimationEnd={() => setGhost(null)}
                />
              ) : null}
              <img
                key={current.id}
                data-testid="lightbox-current"
                className={
                  [
                    view.hasTransform || slide.seq === 0 ? undefined : `lightbox-enter-${slide.dir === 1 ? 'next' : 'prev'}`,
                    current.mime_type === SVG_MIME ? 'lightbox-img-svg' : undefined,
                  ]
                    .filter((c) => c !== undefined)
                    .join(' ') || undefined
                }
                role="img"
                src={urls[current.id] as string}
                alt={current.filename}
                {...view.imgProps}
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
          <div className="lightbox-bar">
            {navigable.length > 1 ? (
              <span className="lightbox-counter" data-testid="lightbox-counter" aria-live="polite">
                {currentIndex + 1} / {navigable.length}
              </span>
            ) : null}
            {isAcceptanceSvgArtifact(current) ? (
              <span className="artifact-acceptance-badge" data-testid="lightbox-acceptance-badge">
                验收样例
              </span>
            ) : null}
            <div className="lightbox-zoom">
              <button
                type="button"
                className="lightbox-zoom-btn"
                data-testid="lightbox-zoom-out"
                aria-label="缩小"
                disabled={view.scale <= 1}
                onClick={() => view.zoomStep(-1)}
              >
                −
              </button>
              <button
                type="button"
                className="lightbox-zoom-level"
                data-testid="lightbox-zoom-level"
                aria-label={`缩放 ${Math.round(view.scale * 100)}%，点击恢复 100%`}
                onClick={() => view.reset()}
              >
                {Math.round(view.scale * 100)}%
              </button>
              <button
                type="button"
                className="lightbox-zoom-btn"
                data-testid="lightbox-zoom-in"
                aria-label="放大"
                disabled={view.scale >= LIGHTBOX_MAX_SCALE}
                onClick={() => view.zoomStep(1)}
              >
                ＋
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}