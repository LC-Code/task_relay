import { buildApp } from './app.js';
import { openDatabase } from './db/index.js';

/**
 * Hub 服务入口（deploy/Dockerfile.hub CMD）。
 * 环境变量：HUB_JWT_SECRET（必需）、HUB_PORT、HUB_HOST、HUB_DATA_DIR。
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

  const hub = openDatabase(`${dataDir}/hub.sqlite`);
  const app = await buildApp({ db: hub.db, jwtSecret: secret, dataDir });
  await app.listen({ port, host });
  console.error(`[hub] listening on ${host}:${port}`);

  const shutdown = async (sig: string): Promise<void> => {
    console.error(`[hub] ${sig} shutting down`);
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