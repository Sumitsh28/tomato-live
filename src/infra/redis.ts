import { Redis } from 'ioredis';
import { config } from '../config/index.ts';
import { logger } from './logger.ts';

function make(name: string, extra: Record<string, unknown> = {}) {
  const client = new Redis(config.redisUrl, {
    connectionName: `tomato-live-${config.role}-${name}`,
    enableAutoPipelining: true,
    maxRetriesPerRequest: 3,
    ...extra,
  });
  client.on('error', (err) => logger.error({ err: err.message, client: name }, 'redis error'));
  return client;
}

/** Commands (hot path). */
export const redis = make('cmd');
/** Dedicated subscriber connection (a connection in subscribe mode can't run commands). */
export const redisSub = make('sub');
/** BullMQ requires maxRetriesPerRequest = null for blocking connections. */
export const bullConnection = () => make('bull', { maxRetriesPerRequest: null, enableAutoPipelining: false });

const P = config.redisPrefix;
/** Every Redis key in one place, so the key space is documented and greppable. */
export const K = {
  geoOnline: `${P}:geo:riders:online`,
  lastSeen: `${P}:riders:lastseen`,
  riderLoc: (id: string) => `${P}:rider:${id}:loc`,
  riderOrders: (id: string) => `${P}:rider:${id}:orders`,
  orderTrack: (id: string) => `${P}:order:${id}:track`,
  orderEta: (id: string) => `${P}:order:${id}:eta`,
  orderEvents: (id: string) => `${P}:order:${id}:events`,
  orderChannel: (id: string) => `${P}:ch:order:${id}`,
  riderChannel: (id: string) => `${P}:ch:rider:${id}`,
  opsChannel: `${P}:ch:ops`,
  dispatchLock: (id: string) => `${P}:lock:dispatch:${id}`,
  locThrottle: (id: string) => `${P}:thr:loc:${id}`,
  locStream: `${P}:stream:locations`,
  rateLimit: (scope: string, subject: string) => `${P}:rl:${scope}:${subject}`,
  tokenVersion: (uid: string) => `${P}:user:${uid}:tv`,
  surgeZones: `${P}:surge:zones`,
  waiting: `${P}:dispatch:waiting`,
  metricsInvariant: `${P}:metrics:invariants`,
};
