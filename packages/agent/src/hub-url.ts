export interface NormalizedHub {
  /** WS 入口：缺省路径补 /api/agent/ws（hub 网关固定入口） */
  wsUrl: string;
  /** REST 基址：仅 scheme://host（followups/artifacts 等拼接用） */
  httpBase: string;
}

/**
 * hub_url 容错归一：配置里写裸地址（ws://host:8081）或带完整路径均合法；
 * WS 连接用补路径后的 wsUrl，REST 拼接用去路径的 httpBase（避免路径串接双份）。
 */
export function normalizeHub(hubUrl: string): NormalizedHub {
  const u = new URL(hubUrl);
  const httpBase = `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
  const path = u.pathname === '' || u.pathname === '/' ? '/api/agent/ws' : u.pathname;
  return { wsUrl: `${u.protocol}//${u.host}${path}`, httpBase };
}