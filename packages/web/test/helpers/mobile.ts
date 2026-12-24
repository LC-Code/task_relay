import { vi } from 'vitest';

/** 测试用 matchMedia 桩：控制 useIsMobile 觔回值（afterEach vi.unstubAllGlobals 自动还原） */
export function stubMatchMedia(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    (query: string) => ({
      matches: matches && query.includes('640'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  );
}
