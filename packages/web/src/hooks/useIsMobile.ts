import { useEffect, useState } from 'react';

/** 移动端断点（与 CSS 媒体查询一致：≤640px 启用 App 壳） */
export const MOBILE_QUERY = '(max-width: 640px)';

interface MediaQueryLike {
  matches: boolean;
  addEventListener?: (type: 'change', listener: (e: { matches: boolean }) => void) => void;
  removeEventListener?: (type: 'change', listener: (e: { matches: boolean }) => void) => void;
}

/**
 * 视口是否为移动端（≤640px，跨断点实时响应）。
 * jsdom 无 matchMedia 实现 → 防御性降级为 false（桌面态），测试用 stubGlobal 注入。
 */
export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? (window.matchMedia(MOBILE_QUERY) as MediaQueryLike).matches
      : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(MOBILE_QUERY) as MediaQueryLike;
    const onChange = (e: { matches: boolean }): void => setMobile(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);
  return mobile;
}
