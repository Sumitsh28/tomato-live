import { Queue } from 'bullmq';
import { bullConnection } from './redis.ts';
import { config } from '../config/index.ts';

const prefix = `${config.redisPrefix}:bull`;

let _dispatch: Queue | null = null;
let _timeouts: Queue | null = null;

export function dispatchQueue(): Queue {
  _dispatch ??= new Queue('dispatch', { connection: bullConnection(), prefix });
  return _dispatch;
}
export function timeoutQueue(): Queue {
  _timeouts ??= new Queue('offer-timeout', { connection: bullConnection(), prefix });
  return _timeouts;
}
export const queuePrefix = prefix;

const baseOpts = { removeOnComplete: true, removeOnFail: 1000, attempts: 5, backoff: { type: 'exponential', delay: 200 } } as const;

/**
 * Ask the worker to (re)dispatch an order. Duplicate requests are harmless:
 * the dispatch job re-reads the order and the database unique indexes reject
 * a second live offer. The job id collapses bursts for the same order.
 */
export async function enqueueDispatch(orderId: string, opts: { delayMs?: number; reason?: string } = {}) {
  const delay = Math.max(0, Math.round(opts.delayMs ?? 0));
  const bucket = delay > 0 ? `r${Math.floor((Date.now() + delay) / 1000)}` : 'now';
  await dispatchQueue().add(
    'dispatch',
    { orderId, reason: opts.reason ?? 'event', enqueuedAt: Date.now() },
    { ...baseOpts, jobId: `d_${orderId}_${bucket}`, delay },
  );
}

export async function enqueueOfferTimeout(offerId: string, delayMs: number) {
  await timeoutQueue().add('offer-timeout', { offerId }, { ...baseOpts, jobId: `t_${offerId}`, delay: Math.max(0, delayMs) });
}

export async function cancelOfferTimeout(offerId: string) {
  try {
    const job = await timeoutQueue().getJob(`t_${offerId}`);
    await job?.remove();
  } catch {
    /* job may be running or gone; the timeout handler is a no-op for accepted offers */
  }
}

export async function closeQueues() {
  await Promise.all([_dispatch?.close(), _timeouts?.close()]);
  _dispatch = null;
  _timeouts = null;
}
