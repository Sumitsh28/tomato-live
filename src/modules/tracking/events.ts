import { redis, redisSub, K } from '../../infra/redis.ts';
import { logger } from '../../infra/logger.ts';

export type TrackEvent = { id: string; type: string; data: Record<string, unknown> };

/**
 * Publish an order event: appended to a capped Redis Stream (so a reconnecting
 * client can replay with Last-Event-ID) and broadcast on pub/sub (so every API
 * instance holding a subscriber gets it live). Best effort: tracking must never
 * fail a business transaction, which has already committed when this runs.
 */
export async function publishOrderEvent(orderId: string, type: string, data: Record<string, unknown>): Promise<string | null> {
  try {
    const payload = JSON.stringify({ ...data, order_id: orderId });
    const id = (await redis.xadd(K.orderEvents(orderId), 'MAXLEN', '~', '500', '*', 'type', type, 'data', payload)) as string;
    await redis.expire(K.orderEvents(orderId), 6 * 3600);
    await redis.publish(K.orderChannel(orderId), JSON.stringify({ id, type, data: JSON.parse(payload) }));
    return id;
  } catch (err) {
    logger.warn({ err, orderId, type }, 'publishOrderEvent failed');
    return null;
  }
}

/** Rider-facing events (new offer, offer expired). Not replayed; riders also poll GET /offers. */
export async function publishRiderEvent(riderId: string, type: string, data: Record<string, unknown>) {
  try {
    await redis.publish(K.riderChannel(riderId), JSON.stringify({ id: String(Date.now()), type, data }));
  } catch (err) {
    logger.warn({ err, riderId, type }, 'publishRiderEvent failed');
  }
}

export async function readEventsSince(orderId: string, lastId: string, count = 500): Promise<TrackEvent[]> {
  // Exclusive range: "(" prefix (Redis >= 6.2)
  const rows = (await redis.xrange(K.orderEvents(orderId), `(${lastId}`, '+', 'COUNT', count)) as [string, string[]][];
  return rows.map(([id, fields]) => {
    const f: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) f[fields[i]!] = fields[i + 1]!;
    return { id, type: f.type ?? 'message', data: safeParse(f.data) };
  });
}

export async function latestEventId(orderId: string): Promise<string> {
  const rows = (await redis.xrevrange(K.orderEvents(orderId), '+', '-', 'COUNT', 1)) as [string, string[]][];
  return rows[0]?.[0] ?? '0-0';
}

function safeParse(s?: string): Record<string, unknown> {
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    return {};
  }
}

/** Compare Redis stream ids "ms-seq". */
export function streamIdGt(a: string, b: string): boolean {
  const [am, as] = a.split('-').map(Number) as [number, number];
  const [bm, bs] = b.split('-').map(Number) as [number, number];
  return am > bm || (am === bm && (as ?? 0) > (bs ?? 0));
}

/**
 * One Redis subscriber per process, reference counted per channel. The first
 * local listener subscribes; the last one to leave unsubscribes.
 */
type Listener = (msg: TrackEvent) => void;
const listeners = new Map<string, Set<Listener>>();
let wired = false;

function wire() {
  if (wired) return;
  wired = true;
  redisSub.on('message', (channel: string, message: string) => {
    const set = listeners.get(channel);
    if (!set?.size) return;
    let evt: TrackEvent;
    try {
      evt = JSON.parse(message);
    } catch {
      return;
    }
    for (const l of set) {
      try {
        l(evt);
      } catch (err) {
        logger.warn({ err }, 'listener threw');
      }
    }
  });
}

export async function subscribe(channel: string, l: Listener): Promise<() => Promise<void>> {
  wire();
  let set = listeners.get(channel);
  if (!set) {
    set = new Set();
    listeners.set(channel, set);
  }
  set.add(l);
  if (set.size === 1) await redisSub.subscribe(channel);
  return async () => {
    const s = listeners.get(channel);
    if (!s) return;
    s.delete(l);
    if (s.size === 0) {
      listeners.delete(channel);
      await redisSub.unsubscribe(channel).catch(() => {});
    }
  };
}
