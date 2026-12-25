/**
 * unified diff → 文件清单元数据解析（T-98 帧瘦身）：Hub 收到 agent task_live_diff 全文后
 * 解析为 LiveDiffFile 清单（path + ±行数）供下行帧与详情 REST 携带——全文不再出 Hub
 * （仅按需接口 GET /api/tasks/:publicId/diff 返回）。与 web 端 parseDiffFiles（web/src/diff.ts
 * 消费侧，多带 chunk 供渲染）同一切分语义：按 `diff --git` 行边界切分，无头 → 空列表。
 */

import { LiveDiffFileSchema } from './dto.js';
import type { LiveDiffFile } from './dto.js';

/** 单文件切片统计 ± 行数：`+`/`-` 前缀且非 `+++`/`---` 头行（与 web 端口径一致） */
function countChunkLines(chunk: string): { additions: number; deletions: number } {
  const lines = chunk.split('\n');
  const additions = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
  const deletions = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
  return { additions, deletions };
}

/** 按 `diff --git` 边界切分 unified diff → 清单元数据；无头/空 diff → 空列表（不猜测文件归属） */
export function parseDiffFileMeta(diff: string): LiveDiffFile[] {
  const chunks = diff.split(/^(?=diff --git )/m).filter((c) => c.startsWith('diff --git '));
  return chunks.map((chunk) => {
    const header = chunk.split('\n', 1)[0] ?? '';
    const bMatch = /^diff --git a\/(.*) b\/(.*)$/.exec(header);
    let path = bMatch?.[2] ?? header.replace(/^diff --git /, '');
    if (path === '/dev/null') path = bMatch?.[1] ?? path;
    const { additions, deletions } = countChunkLines(chunk);
    return LiveDiffFileSchema.parse({ path, additions, deletions });
  });
}
