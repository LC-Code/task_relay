import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * T-113 附件持久缓存（任务/聊天两通道共用机制）：upload/artifact 行写入后内容不可变，
 * 按 id 缓存命中即直拷 destDir、免回源（消除并发拉附件撞 Hub 限速的向量之一）。
 *
 * 键空间 = `<root>/<channel>/<id>/`：uploads 与 artifacts 两表 id 各自自增、命名空间独立可撞
 * （upload#1 ≠ artifact#1），故必须带通道前缀消歧——「两通道共用」指共用同一缓存机制与根目录。
 * 逐出 = 容量 LRU：entry 目录 mtime 即使用时间（get/put 刷新），超容量上限删最久未用 entry。
 * 缓存为 best-effort：get/put/evict 的 FS 异常一律吞掉（回落回源/跳过逐出），不阻断主流程；
 * 仅 clear() 显式抛错（cache_cleared ack 需如实上报失败原因）。
 */

export const DEFAULT_ATTACH_CACHE_MAX_MB = 200;

export type CacheChannel = 'artifacts' | 'uploads';

export interface AttachmentCacheOptions {
  /** 缓存根目录（agent 配置目录内 attach-cache/） */
  root: string;
  /** 容量上限字节（LRU 逐出阈值） */
  maxBytes: number;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const walk = async (d: string): Promise<void> => {
    const items = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      const p = join(d, it.name);
      if (it.isDirectory()) {
        await walk(p);
      } else {
        const st = await stat(p).catch(() => null);
        total += st?.size ?? 0;
      }
    }
  };
  await walk(dir);
  return total;
}

export class AttachmentCache {
  private readonly opts: AttachmentCacheOptions;

  constructor(opts: AttachmentCacheOptions) {
    this.opts = opts;
  }

  private entryDir(channel: CacheChannel, id: number): string {
    return join(this.opts.root, channel, String(id));
  }

  /** 命中 → 返回缓存文件绝对路径并刷新 entry 使用时间（LRU 锚点）；未命中/任何 FS 异常 → null（调用方回源） */
  async get(channel: CacheChannel, id: number, filename: string): Promise<string | null> {
    const dir = this.entryDir(channel, id);
    const file = join(dir, filename);
    try {
      const st = await stat(file);
      if (!st.isFile()) return null;
      await utimes(dir, new Date(), new Date());
      return file;
    } catch {
      return null;
    }
  }

  /** 回源成功后回写缓存并触发容量逐出；异常吞掉（best-effort） */
  async put(channel: CacheChannel, id: number, filename: string, buf: Buffer): Promise<void> {
    const dir = this.entryDir(channel, id);
    try {
      await mkdir(dir, { recursive: true });
      // 原子写：tmp 落盘后 rename 替换——回写中途崩溃不留半文件污染缓存（后续 get 命中损坏图永不修复）
      const tmp = join(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await writeFile(tmp, buf);
      await rename(tmp, join(dir, filename));
      await utimes(dir, new Date(), new Date());
      await this.evict();
    } catch {
      /* best-effort */
    }
  }

  /** LRU 逐出：entry 按目录 mtime 升序（最久未用在前），逐个删除直至总容量 ≤ maxBytes */
  private async evict(): Promise<void> {
    try {
      const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
      const channels = await readdir(this.opts.root).catch(() => [] as string[]);
      for (const ch of channels) {
        const chDir = join(this.opts.root, ch);
        const ids = await readdir(chDir).catch(() => [] as string[]);
        for (const id of ids) {
          const p = join(chDir, id);
          const st = await stat(p).catch(() => null);
          if (!st?.isDirectory()) continue;
          entries.push({ path: p, size: await dirSize(p), mtimeMs: st.mtimeMs });
        }
      }
      let total = entries.reduce((sum, e) => sum + e.size, 0);
      if (total <= this.opts.maxBytes) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const e of entries) {
        if (total <= this.opts.maxBytes) break;
        await rm(e.path, { recursive: true, force: true }).catch(() => undefined);
        total -= e.size;
      }
    } catch {
      /* best-effort */
    }
  }

  /** 清除全部缓存 → 返回释放字节数（cache_cleared ack 上报）；删除失败抛错（ack 如实上报） */
  async clear(): Promise<{ freed_bytes: number }> {
    const freed = await dirSize(this.opts.root).catch(() => 0);
    await rm(this.opts.root, { recursive: true, force: true });
    return { freed_bytes: freed };
  }
}

/** cache_clear 帧处理：删缓存目录并回 ack（ok/freed_bytes 或 ok=false+error）；send 注入便于测试 */
export async function handleCacheClearFrame(send: (frame: Record<string, unknown>) => void, cache: AttachmentCache): Promise<void> {
  try {
    const { freed_bytes } = await cache.clear();
    send({ type: 'cache_cleared', ok: true, freed_bytes });
  } catch (err) {
    // 截断 500 对齐 CacheClearedAckSchema error 上限（超限 hub strict 校验整帧丢弃退化为 504）
    send({ type: 'cache_cleared', ok: false, error: (err instanceof Error ? err.message : 'clear_failed').slice(0, 500) });
  }
}