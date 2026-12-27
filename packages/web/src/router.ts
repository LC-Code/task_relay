import { useEffect, useState } from 'react';

export type Route =
  | { name: 'board' }
  | { name: 'login' }
  | { name: 'register' }
  | { name: 'task'; params: { publicId: string } }
  | { name: 'agents' }
  | { name: 'projects' }
  | { name: 'schedules' }
  | { name: 'chats'; sessionId: number | null; newSessionProjectId?: number | null }
  | { name: 'archive' }
  | { name: 'notifications' }
  | { name: 'stats' }
  | { name: 'reports' }
  | { name: 'more' }
  | { name: 'admin' }
  | { name: 'notfound' };

const PUBLIC_ID_SHAPE = /^T-\d{1,9}$/;
const SESSION_ID_SHAPE = /^\d{1,9}$/;

/** hash → 路由（纯函数，可单测） */
export function parseRoute(hash: string): Route {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const full = raw === '' || raw === '/' ? '/board' : raw;
  // 查询串仅 chats 路由使用（?new=<projectId> 新建会话意图：移动端对话框「聊一聊」跳入）
  const [path, query = ''] = full.split('?');
  const segments = path.split('/').filter((s) => s !== '');
  if (segments.length === 0) return { name: 'board' };
  const [head, param] = segments as [string, string | undefined];
  // 查询串仅 chats 路由认（?new）；其余路由带查询串维持 notfound（不静默吞参）
  if (query !== '' && head !== 'chats') return { name: 'notfound' };
  switch (head) {
    case 'board':
      return segments.length === 1 ? { name: 'board' } : { name: 'notfound' };
    case 'login':
      return segments.length === 1 ? { name: 'login' } : { name: 'notfound' };
    case 'register':
      return segments.length === 1 ? { name: 'register' } : { name: 'notfound' };
    case 'agents':
      return segments.length === 1 ? { name: 'agents' } : { name: 'notfound' };
    case 'projects':
      return segments.length === 1 ? { name: 'projects' } : { name: 'notfound' };
    case 'schedules':
      return segments.length === 1 ? { name: 'schedules' } : { name: 'notfound' };
    case 'archive':
      return segments.length === 1 ? { name: 'archive' } : { name: 'notfound' };
    case 'chats':
      // #/chats 会话列表；#/chats/:id 选中会话（移动端全屏详情 / 桌面左列选中，URL 可分享/深链）。
      // ?new[=<projectId>] = 新建会话表单意图（预选项目；仅列表形态，选中会话时忽略）
      if (segments.length === 1) {
        if (query === '') return { name: 'chats', sessionId: null };
        const params = new URLSearchParams(query);
        if (params.get('new') === null) return { name: 'notfound' };
        const rawProject = params.get('new') ?? '';
        const n = Number(rawProject);
        return { name: 'chats', sessionId: null, newSessionProjectId: rawProject !== '' && Number.isInteger(n) && n > 0 ? n : null };
      }
      if (segments.length === 2 && param && SESSION_ID_SHAPE.test(param)) {
        return { name: 'chats', sessionId: Number(param) };
      }
      return { name: 'notfound' };
    case 'notifications':
      return segments.length === 1 ? { name: 'notifications' } : { name: 'notfound' };
    case 'stats':
      return segments.length === 1 ? { name: 'stats' } : { name: 'notfound' };
    case 'reports':
      return segments.length === 1 ? { name: 'reports' } : { name: 'notfound' };
    case 'more':
      return segments.length === 1 ? { name: 'more' } : { name: 'notfound' };
    case 'admin':
      return segments.length === 1 ? { name: 'admin' } : { name: 'notfound' };
    case 'task':
      if (segments.length === 2 && param && PUBLIC_ID_SHAPE.test(param)) {
        return { name: 'task', params: { publicId: param } };
      }
      return { name: 'notfound' };
    default:
      return { name: 'notfound' };
  }
}

/** 订阅 location.hash 的路由 hook */
export function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = (): void => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

/** 编程式导航（hash 路由） */
export function navigate(hash: string): void {
  window.location.hash = hash;
}

/**
 * 返回上一级（移动端返回键）：应用内已有历史则回退到真实来源页
 * （如 通知→任务详情 返回通知），无历史（深链/新开）时落 fallback 路由。
 */
export function goBack(fallback: string): void {
  if (window.history.length > 1) window.history.back();
  else navigate(fallback);
}