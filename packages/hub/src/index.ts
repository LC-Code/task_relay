import { buildApp } from './app.js';
import { pruneTaskEvents } from './db/repositories.js';
import { openDatabase } from './db/index.js';

/**
 * Hub 服务入口（deploy/Dockerfile.hub CMD）。
 * 环境变量：HUB_JWT_SECRET（必需）、HUB_PORT、HUB_HOST、HUB_DATA_DIR、
 * HUB_WAITING_REMIND_S（T-102 waiting_confirm 等待提醒阈值秒，缺省 86400=24h）、
 * HUB_WATCHDOG_S（看门狗/僵尸/提醒扫描周期秒，缺省 15）。
 */

async function main(): Promise<void> {
  const secret = process.env.HUB_JWT_SECRET;
  if (!secret || secret.length < 32) {
    console.error('[hub] HUB_JWT_SECRET missing or < 32 chars');
    process.exit(1);
  }
  const port = Number(process.env.HUB_PORT ?? 8080);
  const host = process.env.HUB_HOST ?? '0.0.0.0';
  const dataDir = process.env.HUB_DATA_DIR ?? './data';
  const waitingRemindS = Number(process.env.HUB_WAITING_REMIND_S ?? '');
  const watchdogS = Number(process.env.HUB_WATCHDOG_S ?? '');

  const hub = openDatabase(`${dataDir}/hub.sqlite`);
  // B4 保留策略：启动清理 + 每日清理（终态任务事件 7 天）
  const prune = (): void => {
    const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const n = pruneTaskEvents(hub.db, cutoff);
    if (n > 0) console.error(`[hub] pruned ${n} task_events`);
  };
  prune();
  const pruneTimer = setInterval(prune, 24 * 3600 * 1000);
  const app = await buildApp({
    db: hub.db,
    jwtSecret: secret,
    dataDir,
    // T-102：等待提醒阈值（非法/未设置 → 缺省 24h）+ 看门狗周期（E2E/测试可加速）
    ...(Number.isFinite(waitingRemindS) && waitingRemindS > 0 ? { waitingRemindMs: waitingRemindS * 1000 } : {}),
    ...(Number.isFinite(watchdogS) && watchdogS > 0 ? { gateway: { watchdogIntervalMs: watchdogS * 1000 } } : {}),
  });
  await app.listen({ port, host });
  console.error(`[hub] listening on ${host}:${port}`);

  const shutdown = async (sig: string): Promise<void> => {
    console.error(`[hub] ${sig} shutting down`);
    clearInterval(pruneTimer);
    await app.close();
    hub.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[hub] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});