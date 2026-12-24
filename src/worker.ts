import { Worker } from 'bullmq';
import pg from 'pg';
import { config } from './config/index.ts';
import { logger } from './infra/logger.ts';
import { bullConnection } from './infra/redis.ts';
import { queuePrefix } from './infra/queue.ts';
import { dispatchOrder, expireOffer, sweepExpiredOffers, reconcileReadyOrders } from './modules/dispatch/matcher.ts';
import {
  sweepOfflineRiders,
  reassignSilentRiders,
  relayOutbox,
  snapshotRiderPositions,
  writeLocationHistory,
  rebuildRiderOrderSets,
  purgeOld,
  asLeader,
} from './modules/dispatch/loops.ts';
import { computeSurge } from './modules/dispatch/surge.ts';
import { classifyOpenOrders } from './modules/support/delay.ts';
import { runInvariants } from './modules/admin/invariants.ts';

type Loop = { name: string; everyMs: number; fn: () => Promise<unknown>; leader?: boolean };

/**
 * The worker: queue consumers (dispatch, offer timeouts) plus self-healing
 * background loops. Every loop is idempotent, so running several workers is
 * safe; singleton loops use a Redis leader lock to avoid duplicate work.
 */
export async function startWorker() {
  const dispatchWorker = new Worker(
    'dispatch',
    async (job) => {
      const res = await dispatchOrder(job.data.orderId);
      return res;
    },
    { connection: bullConnection(), prefix: queuePrefix, concurrency: config.dispatchConcurrency },
  );
  const timeoutWorker = new Worker('offer-timeout', async (job) => expireOffer(job.data.offerId), { connection: bullConnection(), prefix: queuePrefix, concurrency: 16 });
  for (const w of [dispatchWorker, timeoutWorker]) {
    w.on('failed', (job, err) => logger.warn({ queue: w.name, jobId: job?.id, err: err?.message }, 'job failed'));
    w.on('error', (err) => logger.error({ queue: w.name, err: err.message }, 'worker error'));
  }

  const loops: Loop[] = [
    { name: 'outbox', everyMs: 1000, fn: () => relayOutbox() },
    { name: 'expire-offers', everyMs: 2000, fn: () => sweepExpiredOffers(), leader: true },
    { name: 'reconcile-ready', everyMs: 3000, fn: () => reconcileReadyOrders(), leader: true },
    { name: 'offline-riders', everyMs: 5000, fn: () => sweepOfflineRiders(), leader: true },
    { name: 'reassign-silent', everyMs: 10_000, fn: () => reassignSilentRiders(), leader: true },
    { name: 'location-history', everyMs: 1000, fn: () => writeLocationHistory(), leader: true },
    { name: 'rider-snapshot', everyMs: 30_000, fn: () => snapshotRiderPositions(), leader: true },
    { name: 'surge', everyMs: 10_000, fn: () => (config.featureSurge ? computeSurge() : Promise.resolve()), leader: true },
    { name: 'delays', everyMs: 30_000, fn: () => classifyOpenOrders(), leader: true },
    { name: 'invariants', everyMs: 10_000, fn: () => runInvariants(), leader: true },
    { name: 'rider-order-sets', everyMs: 60_000, fn: () => rebuildRiderOrderSets(), leader: true },
    { name: 'purge', everyMs: 3_600_000, fn: () => purgeOld(), leader: true },
  ];

  const timers: NodeJS.Timeout[] = [];
  const running = new Set<string>();
  const tick = (l: Loop) => async () => {
    if (running.has(l.name)) return; // never overlap with itself
    running.add(l.name);
    try {
      if (l.leader) await asLeader(l.name, Math.max(l.everyMs * 2, 5000), l.fn);
      else await l.fn();
    } catch (err: any) {
      logger.warn({ loop: l.name, err: err?.message }, 'loop iteration failed');
    } finally {
      running.delete(l.name);
    }
  };
  if (config.runBackgroundLoops) {
    for (const l of loops) timers.push(setInterval(tick(l), l.everyMs));
  }

  // LISTEN for outbox notifications: relay within milliseconds of commit.
  let listener: pg.Client | null = null;
  const outboxTick = tick(loops[0]!);
  if (config.runBackgroundLoops) {
    listener = new pg.Client({ connectionString: config.databaseUrl, application_name: 'tomato-live-outbox-listener' });
    try {
      await listener.connect();
      await listener.query('LISTEN tl_outbox');
      listener.on('notification', () => void outboxTick());
      listener.on('error', (err) => logger.warn({ err: err.message }, 'outbox listener error (poll fallback continues)'));
    } catch (err: any) {
      logger.warn({ err: err?.message }, 'outbox LISTEN unavailable; polling only');
      listener = null;
    }
  }

  logger.info({ concurrency: config.dispatchConcurrency, loops: config.runBackgroundLoops }, 'worker started');
  return async function stopWorker() {
    timers.forEach(clearInterval);
    await listener?.end().catch(() => {});
    await Promise.all([dispatchWorker.close(), timeoutWorker.close()]);
  };
}
