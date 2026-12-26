import { describe, expect, it } from 'vitest';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import {
  AgentConnection,
  createWsTransport,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  type HelloPayload,
} from '../src/ws-client.js';

/**
 * T-130 · handshakeTimeout（2026-12-27 服务器冻结事故）：服务器半冻结（内核应答 TCP、
 * 用户态挂起）时 agent WS 重连 TCP 握手通过但握手（TLS/Upgrade）永不完成——ws 库缺省
 * 无握手超时 → 连接永久卡 CONNECTING（无 open、无 error、无 close）→ 重连逻辑（挂 close）
 * 永不触发 → 静默失联且恢复后不自愈。本组测试用真 ws + 真停摆服务器复现事故场景，验证：
 * ① 握手超时 → error→close → 既有退避重链接管；② 冻结解除后同端口自动回连（无人工干预）；
 * ③ 重连尝试/失败原因日志可观测。
 */

const HELLO: HelloPayload = {
  protocol: 1,
  hostname: 't130-test',
  version: '0.0.0-test',
  project_id: 1,
  allowed_workdirs: [],
  max_concurrency: 1,
  running_tasks: [],
  completed_pending: [],
};

/** 停摆服务器：接受 TCP 但永不响应（模拟内核应答 TCP 而用户态冻结；ws:// 与 wss:// 均停摆） */
async function listenStall(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // 故意不响应任何字节
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve()); // 重复 close 报错也吞掉（幂等清理）
      }),
  };
}

function makeConn(urlFor: () => string, handshakeTimeoutMs = 300) {
  const logs: string[] = [];
  let factoryCalls = 0;
  let connected = false;
  const conn = new AgentConnection({
    token: 'tr_t130',
    transportFactory: () => {
      factoryCalls += 1;
      return createWsTransport(urlFor(), { headers: {}, handshakeTimeoutMs });
    },
    log: (m) => logs.push(m),
    handlers: {
      getHello: () => HELLO,
      onFrame: () => {},
      onConnected: () => {
        connected = true;
      },
      onDisconnected: () => {},
    },
    jitter: false, // 确定性退避（1s/2s/4s…），时间窗断言稳定
  });
  conn.start();
  return {
    logs,
    factoryCalls: () => factoryCalls,
    isConnected: () => connected,
    stop: () => conn.stop(),
  };
}

async function waitUntil(pred: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitUntil(${timeoutMs}ms) 超时: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('T-130 handshakeTimeout（服务器半冻结静默失联）', () => {
  it('缺省握手超时为 15s（生产值）', () => {
    expect(DEFAULT_HANDSHAKE_TIMEOUT_MS).toBe(15_000);
  });

  it('ws:// 握手无响应 → 超时掐断 → error+close → 退避重连，日志可观测', async () => {
    const stall = await listenStall();
    const h = makeConn(() => `ws://127.0.0.1:${stall.port}/`);
    try {
      // 首次尝试停摆超时 → close → 1s 退避 → 第二次尝试（jitter=false）
      await waitUntil(() => h.factoryCalls() >= 2, 6000, '重连后的第二次连接尝试');
      expect(h.isConnected()).toBe(false);
      // 验收③：失败原因 + 重连排程日志（事故零日志盲区消除）
      expect(h.logs.some((l) => l.includes('timed out'))).toBe(true);
      expect(h.logs.some((l) => l.includes('reconnect'))).toBe(true);
    } finally {
      h.stop();
      await stall.close();
    }
  }, 15_000);

  it('wss:// TLS 握手挂起（事故原景：TCP 通、TLS 永不完成）→ 超时触发重连', async () => {
    const stall = await listenStall();
    const h = makeConn(() => `wss://127.0.0.1:${stall.port}/`);
    try {
      await waitUntil(() => h.factoryCalls() >= 2, 6000, '重连后的第二次连接尝试');
      expect(h.logs.some((l) => l.includes('timed out'))).toBe(true);
    } finally {
      h.stop();
      await stall.close();
    }
  }, 15_000);

  it('冻结解除自动回连：停摆服务器换同端口真 WS 服务器 → hello 握手完成（验收②，无人工干预）', async () => {
    const stall = await listenStall();
    const port = stall.port;
    const h = makeConn(() => `ws://127.0.0.1:${port}/`);
    let wss: WebSocketServer | null = null;
    try {
      // 等首次冻结尝试超时并排程重连
      await waitUntil(() => h.logs.some((l) => l.includes('timed out')), 6000, '首次握手超时');
      // 冻结解除：同端口换真 WS 服务器（hello 回 hello_ok）
      await stall.close();
      wss = new WebSocketServer({ host: '127.0.0.1', port });
      wss.on('connection', (socket) => {
        socket.on('message', (data) => {
          const frame = JSON.parse(String(data)) as { type?: string };
          if (frame.type === 'hello') socket.send(JSON.stringify({ type: 'hello_ok', agent_id: '1' }));
        });
      });
      await new Promise<void>((resolve) => wss?.once('listening', resolve));
      // 无人工干预：退避定时器到点 → 连上 → hello/hello_ok → onConnected
      await waitUntil(() => h.isConnected(), 8000, '冻结解除后自动回连');
      expect(h.logs.some((l) => l.includes('reconnect'))).toBe(true); // 重连尝试可观测
    } finally {
      h.stop();
      wss?.close();
      await stall.close(); // 已换 wss 时 stall 已关（幂等）
    }
  }, 25_000);
});