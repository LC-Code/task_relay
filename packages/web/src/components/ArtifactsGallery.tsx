import { INLINE_PREVIEW_MIMES } from '@taskrelay/shared';
import { useEffect, useState, type ReactElement } from 'react';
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
  const [lightbox, setLightbox] = useState<{ url: string; filename: string } | null>(null);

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
                <img
                  className="artifact-thumb"
                  role="img"
                  data-testid={`artifact-img-${a.id}`}
                  src={urls[a.id]}
                  alt={a.filename}
                  onClick={() => setLightbox({ url: urls[a.id] as string, filename: a.filename })}
                />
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
      {lightbox ? (
        <div
          className="lightbox"
          data-testid="lightbox"
          role="dialog"
          aria-label="附件预览"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightbox(null);
          }}
        >
          <img role="img" src={lightbox.url} alt={lightbox.filename} />
          <button type="button" onClick={() => setLightbox(null)}>
            关闭
          </button>
        </div>
      ) : null}
    </section>
  );
}