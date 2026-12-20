import { useEffect, useRef, useState } from 'react';

/**
 * 跨环境复制：优先异步 Clipboard API（仅安全上下文 HTTPS/localhost 可用）；
 * 不可用/抛错时回退隐藏 textarea + execCommand（非安全上下文如 LAN IP 访问）。
 * 返回是否成功，调用方据此给出显式反馈。
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 非安全上下文/权限拒绝 → 兜底 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.('copy') ?? false;
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export type CopyState = 'idle' | 'ok' | 'fail';

/** 复制反馈状态机：ok→「已复制」2.5s 后回落；fail→「复制失败」保持到下次点击/卸载 */
export function useCopyFeedback(): { state: CopyState; run: (text: string) => Promise<void> } {
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const run = async (text: string): Promise<void> => {
    const ok = await copyText(text);
    setState(ok ? 'ok' : 'fail');
    if (timer.current) clearTimeout(timer.current);
    if (ok) timer.current = setTimeout(() => setState('idle'), 2500);
  };
  return { state, run };
}