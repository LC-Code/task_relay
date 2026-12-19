/** 测试用 WebSocket 替身：记录实例，可模拟 open/message/close。 */
export class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static reset(): void {
    MockWebSocket.instances = [];
  }

  readonly OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  simulateOpen(): void {
    this.readyState = this.OPEN;
    this.onopen?.({});
  }

  simulateMessage(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  simulateRawMessage(data: string): void {
    this.onmessage?.({ data });
  }

  simulateClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }
}

/** 安装 MockWebSocket 为全局 WebSocket 构造器 */
export function installMockWebSocket(): void {
  MockWebSocket.reset();
  vi_stubGlobalWebSocket(MockWebSocket);
}

function vi_stubGlobalWebSocket(ctor: unknown): void {
  // eslint-disable-next-line no-undef
  (globalThis as Record<string, unknown>).WebSocket = ctor;
}

export function lastSocket(): MockWebSocket {
  const list = MockWebSocket.instances;
  if (list.length === 0) throw new Error('no MockWebSocket instance created');
  return list[list.length - 1] as MockWebSocket;
}