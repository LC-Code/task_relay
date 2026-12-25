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

// jsdom Blob 缺 .text()（undici Response.blob() 产物即 jsdom Blob）：按 FileReader 语义补齐，
// 供 svg 附件净化管线（fetchArtifact → blob.text → sanitizeSvgDocument）测试使用
if (typeof Blob.prototype.text !== 'function') {
  Object.defineProperty(Blob.prototype, 'text', {
    value(this: Blob): Promise<string> {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(this);
      });
    },
    configurable: true,
    writable: true,
  });
}