import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.location.hash = '';
});

// jsdom 未实现 objectURL：统一 stub（附件画廊/灯箱测试依赖）
Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:mock-object-url'), configurable: true, writable: true });
Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true, writable: true });