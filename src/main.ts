import { config } from './config/index.ts';
import { logger } from './infra/logger.ts';
import { pool } from './infra/db.ts';
import { redis, redisSub } from './infra/redis.ts';
import { closeQueues } from './infra/queue.ts';
import { migrate } from './infra/migrate.ts';
import { buildApp } from './app.ts';
import { startWorker } from './worker.ts';
import { seedAdmin } from './modules/auth/routes.ts';
import { closeAllStreams } from './modules/tracking/routes.ts';

async function main() {
  if (process.env.MIGRATE_ON_BOOT !== 'false') await migrate();
  await seedAdmin();
  if (config.enableEvalHooks) logger.warn('ENABLE_EVAL_HOOKS is on: POST /api/eval/actors is exposed');

  const app = config.role === 'worker' ? null : await buildApp();
  const stopWorker = config.role === 'api' ? null : await startWorker();
  if (app) await app.listen({ port: config.port, host: config.host });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down gracefully');
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      closeAllStreams(); // clients reconnect elsewhere (retry: 3000)
      await app?.close(); // stop accepting, finish in-flight requests
      await stopWorker?.(); // finish in-flight jobs
      await closeQueues();
      await pool.end();
      redis.disconnect();
      redisSub.disconnect();
    } catch (err) {
      logger.error({ err }, 'error during shutdown');
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled rejection'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
