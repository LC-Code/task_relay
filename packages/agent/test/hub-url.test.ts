import { describe, expect, it } from 'vitest';
import { normalizeHub } from '../src/hub-url';

describe('normalizeHub', () => {
  it('裸地址补 /api/agent/ws（WS 入口固定），REST 基址仅 scheme://host', () => {
    const n = normalizeHub('ws://127.0.0.1:8081');
    expect(n.wsUrl).toBe('ws://127.0.0.1:8081/api/agent/ws');
    expect(n.httpBase).toBe('http://127.0.0.1:8081');
  });

  it('wss + 完整路径保留（显式配置不篡改）', () => {
    const n = normalizeHub('wss://hub.example.com/custom/path');
    expect(n.wsUrl).toBe('wss://hub.example.com/custom/path');
    expect(n.httpBase).toBe('https://hub.example.com');
  });

  it('根路径 / 视同裸地址', () => {
    expect(normalizeHub('wss://h.dev/').wsUrl).toBe('wss://h.dev/api/agent/ws');
    expect(normalizeHub('wss://h.dev').wsUrl).toBe('wss://h.dev/api/agent/ws');
  });
});