import type { CSSProperties, ReactElement } from 'react';

/** 骨架条宽度序列（错落拟列表/卡片密度；按行取模循环） */
const SKELETON_WIDTHS = ['92%', '78%', '85%', '64%', '72%', '88%'];

export interface SkeletonProps {
  /** 占位条数（缺省 4；密集列表页可加大） */
  rows?: number;
  /** data-testid（页面级唯一；测试三态断言用） */
  testId?: string;
  /** 附加类名（版式微调） */
  className?: string;
  style?: CSSProperties;
}

/**
 * 页面骨架屏（T-117）：首次进入无缓存时的占位 shimmer 条，替代整页「加载中…」空白。
 * 二次进入缓存命中不渲染本组件（stale-while-revalidate 直接呈现旧数据）。
 * role=status + aria-busy：读屏器语义与旧「加载中…」提示对齐。
 */
export function Skeleton({ rows = 4, testId = 'page-skeleton', className, style }: SkeletonProps): ReactElement {
  return (
    <div
      className={className === undefined ? 'page-skeleton' : `page-skeleton ${className}`}
      data-testid={testId}
      role="status"
      aria-busy="true"
      aria-label="加载中"
      style={style}
    >
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="skeleton-bar" style={{ width: SKELETON_WIDTHS[i % SKELETON_WIDTHS.length] }} />
      ))}
    </div>
  );
}