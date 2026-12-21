import { INLINE_PREVIEW_MIMES } from '@taskrelay/shared';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react';
import type { ApiClient } from '../api/client';
import { formatBytes } from '../format';
import type { Artifact } from '../api/types';

export interface ArtifactsGalleryProps {
  artifacts: Artifact[];
  client: ApiClient;
  /** 区块标题（同步用作 aria-label；默认「附件」，效果图区传「效果图 · 可视化验收」） */
  title?: string;
  /** data-testid（默认 'artifacts-gallery'；效果图区传独立值避免两区并存时重名） */
  testId?: string;
}

export function isInlineArtifact(a: Artifact): boolean {
  return (INLINE_PREVIEW_MIMES as readonly string[]).includes(a.mime_type);
}

/**
 * 产物画廊（附件/效果图共用）：inline 白名单 mime（shared INLINE_PREVIEW_MIMES）→ 缩略图+灯箱；
 * 其余一律 attachment 下载（security H4）。下载端点需 Authorization 头 → blob 取回再 objectURL。
 */
export function ArtifactsGallery({ artifacts, client, title = '附件', testId = 'artifacts-gallery' }: ArtifactsGalleryProps): ReactElement {
  const [urls, setUrls] = useState<Record<number, string>>({});
  const [lightboxId, setLightboxId] = useState<number | null>(null);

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
    const next = (currentIndex + delta + navigable.length) % navigable.length;
    setLightboxId(navigable[next].id);
  };

  // 悬挂守卫：artifacts prop 刷新使被展示产物移除时关闭灯箱，避免陈旧 id 在刷新回来后意外重开
  useEffect(() => {
    if (lightboxId !== null && current === null) setLightboxId(null);
  }, [lightboxId, current]);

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
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightboxId(null);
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
            <img role="img" src={urls[current.id] as string} alt={current.filename} />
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
            <button type="button" onClick={() => setLightboxId(null)}>
              关闭
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}