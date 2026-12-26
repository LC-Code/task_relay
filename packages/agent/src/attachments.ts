import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentCache, CacheChannel } from './attach-cache.js';

/**
 * 任务/聊天图片附件下载（→ 本地落盘）：
 * 任务通道 GET /api/agent/artifacts/:id、聊天通道 GET /api/agent/uploads/:id（均 X-Agent-Key）；
 * 文件名净化对齐 Hub sanitizeFilename；fetchFn 注入点便于测试。失败即整体失败（调用方决定 fail 帧语义）。
 *
 * T-113 可靠性双轨：
 * - 下载重试：429/5xx/网络错做有界指数退避（≤4 次尝试，尊重 Retry-After）；404/403 等即失败不重试；
 * - 缓存优先：命中本地 attach-cache 直拷 destDir 免回源，未命中回源并回写（见 attach-cache.ts）。
 */

export interface TaskImageAttachment {
  id: number;
  filename: string;
  mime_type: string;
  size: number;
}

export interface AttachmentDeps {
  hubHttpBase: string;
  agentToken: string;
  fetchFn?: typeof fetch;
  /** 附件缓存（T-113）：命中直拷、未命中回写；缺省 = 无缓存纯回源 */
  cache?: AttachmentCache;
  /** 退避 sleep 注入点（测试即时返回）；缺省 setTimeout */
  sleep?: (ms: number) => Promise<void>;
}

/** 文件名净化：仅 basename、剥离控制字符与穿越段；空回落 image */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'image';
  return cleaned;
}

export type DownloadImagesResult = { ok: true; paths: string[] } | { ok: false; code: string };

/* ---------- T-113 下载重试（有界指数退避） ---------- */

const DOWNLOAD_MAX_ATTEMPTS = 4;
const DOWNLOAD_BACKOFF_BASE_MS = 500;
/** Retry-After 上限（防服务端异常大值挂死回合） */
const RETRY_AFTER_CAP_MS = 30_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 可重试状态码：429（限速）与 5xx（服务端瞬时故障）；其余 4xx（404/403 等）即失败 */
function retryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Retry-After 解析：整数秒优先，回落 HTTP-date；非法/缺失 → null（走指数退避） */
function retryAfterMs(res: Response): number | null {
  const header = res.headers.get('retry-after');
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, RETRY_AFTER_CAP_MS);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), RETRY_AFTER_CAP_MS);
  return null;
}

/** 有界重试下载：返回最终 Response（ok 或重试耗尽后的可重试状态，调用方判 !res.ok）；
 *  网络错重试耗尽抛 Error（调用方映射为 network 失败码）。可重试状态未耗尽继续退避重试。 */
async function fetchWithRetry(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  sleep: (ms: number) => Promise<void>,
): Promise<Response> {
  let lastStatus = 0;
  let lastRetryAfter: number | null = null;
  let lastNetError: Error | null = null;
  for (let attempt = 0; attempt < DOWNLOAD_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      // 退避：有 Retry-After 优先（服务端明确告知），否则指数退避 base*2^(attempt-1)
      await sleep(lastRetryAfter ?? DOWNLOAD_BACKOFF_BASE_MS * 2 ** (attempt - 1));
    }
    lastRetryAfter = null;
    try {
      const res = await fetchFn(url, { headers });
      if (res.ok || !retryableStatus(res.status)) return res;
      res.body?.cancel().catch(() => undefined); // 丢弃可重试响应体：释放连接不靠 GC
      lastStatus = res.status;
      lastRetryAfter = retryAfterMs(res);
    } catch (err) {
      lastNetError = err instanceof Error ? err : new Error('network_error');
      lastStatus = 0;
    }
  }
  if (lastStatus > 0) {
    // 重试耗尽仍是可重试状态：返回末次响应让调用方走 http_<status> 失败语义
    return new Response(null, { status: lastStatus });
  }
  throw lastNetError ?? new Error('network_error');
}

/** 下载循环（任务/聊天通道共用）：逐张取回写 destDir；任一失败即整体失败（不留半状态给调用方裁定） */
async function downloadFiles(
  deps: AttachmentDeps,
  files: ReadonlyArray<TaskImageAttachment>,
  urlFor: (id: number) => string,
  destDir: string,
  channel: CacheChannel,
): Promise<DownloadImagesResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  try {
    await mkdir(destDir, { recursive: true });
  } catch (err) {
    return { ok: false, code: err instanceof Error ? err.message : 'mkdir_failed' };
  }
  const paths: string[] = [];
  for (const att of files) {
    try {
      const name = safeFilename(att.filename);
      const dest = join(destDir, name);
      // 缓存优先：命中直拷（免回源，消除限速撞线向量之一）
      if (deps.cache) {
        const cached = await deps.cache.get(channel, att.id, name);
        if (cached) {
          try {
            await copyFile(cached, dest);
            paths.push(dest);
            continue;
          } catch {
            // entry 被并发清除（clear-cache 竞态）等 FS 异常 → 回落回源（best-effort 承诺：缓存失败不阻断主流程）
          }
        }
      }
      const res = await fetchWithRetry(fetchFn, urlFor(att.id), { 'x-agent-key': `Bearer ${deps.agentToken}` }, sleep);
      if (!res.ok) return { ok: false, code: `http_${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      await writeFile(dest, buf);
      await deps.cache?.put(channel, att.id, name, buf);
      paths.push(dest);
    } catch (err) {
      return { ok: false, code: err instanceof Error ? err.message : 'network_error' };
    }
  }
  return { ok: true, paths };
}

export async function downloadTaskImages(
  deps: AttachmentDeps,
  input: { taskId: string; attachments: ReadonlyArray<TaskImageAttachment>; destDir: string },
): Promise<DownloadImagesResult> {
  return downloadFiles(
    deps,
    input.attachments,
    (id) => `${deps.hubHttpBase}/api/agent/artifacts/${id}`,
    input.destDir,
    'artifacts',
  );
}

/** 聊天图片附件下载（chat_assign.images → 仓库外临时目录，回合 prompt 烘入本地路径供 Read 查看；
 *  回合结束由调用方清理目录——destDir 由调用方按 chat-inputs/<chat_id>-<message_id> 构造） */
export async function downloadChatImages(
  deps: AttachmentDeps,
  input: { images: ReadonlyArray<TaskImageAttachment>; destDir: string },
): Promise<DownloadImagesResult> {
  return downloadFiles(deps, input.images, (id) => `${deps.hubHttpBase}/api/agent/uploads/${id}`, input.destDir, 'uploads');
}