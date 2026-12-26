import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { queryCacheClear } from '../src/cache/queryCache';
import { setChatDraftStorage } from '../src/chat-draft';

// T-124 聊天草稿存储隔离边界：每用例注入独立内存替身——草稿读写发生在 src 模块内部，
// jsdom 全局 localStorage 的跨用例清理可靠性不足，用例级残留会污染后一用例的挂载恢复
// （半写文本/图片队列串会话）；每用例重置为缺省 localStorage
beforeEach(() => {
  const mem = new Map<string, string>();
  setChatDraftStorage({
    getItem: (key) => mem.get(key) ?? null,
    setItem: (key, value) => {
      mem.set(key, value);
    },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  // T-117 查询缓存是用例间隔离边界：模块级 Map 跨用例残留会让后一用例首渲染
  // 命中前一用例数据（stale-while-revalidate 语义），每用例后全量清空
  queryCacheClear();
  setChatDraftStorage(null);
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