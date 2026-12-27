import type { SocketStatus } from '../../src/ws/socket';

/**
 * 测试假 WS store（仅实现面板/页面消费的三个接口）：状态恒 open（T-121 轮询治理下
 * 面板零轮询——复现生产实时通道场景：气泡上屏只能靠本地追加/chat.event 帧）+
 * emit 手动发帧（模拟 hub 实时帧到达）。SocketProvider 消费处需 as unknown as UserSocketStore。
 */
export function fakeOpenStore(): {
  getStatus: () => SocketStatus;
  onStatusChange: (cb: (s: SocketStatus) => void) => () => void;
  onFrame: (cb: (f: unknown) => void) => () => void;
  emit: (f: unknown) => void;
} {
  const frameListeners: Array<(f: unknown) => void> = [];
  const status: SocketStatus = 'open';
  return {
    getStatus: () => status,
    onStatusChange: () => () => undefined,
    onFrame: (cb) => {
      frameListeners.push(cb);
      return () => {
        const i = frameListeners.indexOf(cb);
        if (i >= 0) frameListeners.splice(i, 1);
      };
    },
    emit: (f) => {
      for (const cb of frameListeners) cb(f);
    },
  };
}