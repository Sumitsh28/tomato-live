import { pool, withTx } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { enqueueDispatch } from '../../infra/queue.ts';
import { writeOutbox } from '../../infra/outbox.ts';
import { logger } from '../../infra/logger.ts';
import { config } from '../../config/index.ts';
import { insertOrderEvent } from '../orders/service.ts';
import { publishOrderEvent, publishRiderEvent } from '../tracking/events.ts';
import { readRiderLoc } from '../tracking/eta.ts';
import { kickWaitingOrdersNear } from './kick.ts';

/**
 * Riders silent for RIDER_OFFLINE_SECONDS: leave the geo index, become OFFLINE
 * in Postgres (with the true last-seen time) and give back any pending offer.
 * O(log n + k): only the riders who actually went silent are read.
 */
export async function sweepOfflineRiders(): Promise<number> {
  const cutoff = Date.now() - config.riderOfflineSeconds * 1000;
  const stale = (await redis.zrangebyscore(K.lastSeen, '-inf', cutoff, 'WITHSCORES', 'LIMIT', 0, 1000)) as string[];
  if (!stale.length) return 0;
  const ids: string[] = [];
  const seenAt: number[] = [];
  for (let i = 0; i < stale.length; i += 2) {
    ids.push(stale[i]!);
    seenAt.push(Number(stale[i + 1]));
  }
  // Remove only if the score is still stale (a ping may have landed meanwhile).
  const removed: string[] = [];
  for (const id of ids) {
    const ok = await redis.eval(
      `local s = redis.call('ZSCORE', KEYS[1], ARGV[1]) if s and tonumber(s) <= tonumber(ARGV[2]) then redis.call('ZREM', KEYS[1], ARGV[1]) redis.call('ZREM', KEYS[2], ARGV[1]) return 1 end return 0`,
      2,
      K.lastSeen,
      K.geoOnline,
      id,
      cutoff,
    );
    if (ok === 1) removed.push(id);
  }
  if (!removed.length) return 0;
  const lastSeenFor = removed.map((id) => new Date(seenAt[ids.indexOf(id)]!));
  await pool.query(
    `UPDATE riders r SET status = 'OFFLINE', last_seen_at = v.seen
       FROM unnest($1::uuid[], $2::timestamptz[]) AS v(id, seen)
      WHERE r.id = v.id AND r.status = 'ONLINE'`,
    [removed, lastSeenFor],
  );
  const freed = await pool.query(`UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE rider_id = ANY($1::uuid[]) AND status = 'PENDING' RETURNING order_id, rider_id`, [removed]);
  for (const row of freed.rows) {
    await pool.query(`UPDATE orders SET dispatch_status = 'UNASSIGNED', next_dispatch_at = now() WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`, [row.order_id]);
    await enqueueDispatch(row.order_id, { reason: 'rider_offline' });
    void publishRiderEvent(row.rider_id, 'offer_expired', { order_id: row.order_id, reason: 'offline' });
  }
  logger.info({ count: removed.length, released: freed.rowCount }, 'riders marked offline');
  return removed.length;
}

/**
 * An assigned rider who went silent before pickup: after
 * REASSIGN_AFTER_SILENT_SECONDS the order is taken back (capacity released in
 * the same transaction) and re-dispatched. After pickup it cannot move, so ops
 * get a RIDER_SIGNAL_LOST delay reason instead.
 */
export async function reassignSilentRiders(): Promise<number> {
  const r = await pool.query(
    `SELECT o.id, o.rider_id FROM orders o JOIN riders r ON r.id = o.rider_id
      WHERE o.status = 'READY' AND r.status = 'OFFLINE' AND r.last_seen_at < now() - make_interval(secs => $1)
      LIMIT 100`,
    [config.reassignAfterSilentSeconds],
  );
  let n = 0;
  for (const row of r.rows) {
    const done = await reassignOrder(row.id, row.rider_id, 'rider_silent', null).catch((err) => (logger.warn({ err }, 'reassign failed'), false));
    if (done) n++;
  }
  return n;
}

/** Take an assigned (not yet picked up) order back from a rider. Lock order: orders -> offers -> riders. */
export async function reassignOrder(orderId: string, fromRider: string, reason: string, actor: { role: string; id: string } | null): Promise<boolean> {
  const ok = await withTx(async (tx) => {
    const o = await tx.query(`SELECT id FROM orders WHERE id = $1 AND status = 'READY' AND rider_id = $2 FOR UPDATE`, [orderId, fromRider]);
    if (!o.rowCount) return false;
    await tx.query(`UPDATE orders SET rider_id = NULL, batch_id = NULL, assigned_at = NULL, dispatch_status = 'UNASSIGNED', next_dispatch_at = now(), updated_at = now(), version = version + 1 WHERE id = $1`, [orderId]);
    await tx.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'ACCEPTED'`, [orderId]);
    await tx.query(`UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1 AND active_orders > 0`, [fromRider]);
    await insertOrderEvent(tx, orderId, 'rider.unassigned', null, null, actor, { rider_id: fromRider, reason });
    await writeOutbox(tx, 'order.redispatch', orderId, { orderId, reason });
    return true;
  });
  if (ok) {
    await redis.srem(K.riderOrders(fromRider), orderId);
    void publishRiderEvent(fromRider, 'order_unassigned', { order_id: orderId, reason });
    void publishOrderEvent(orderId, 'rider_unassigned', { reason, dispatch_status: 'UNASSIGNED' });
    await enqueueDispatch(orderId, { reason });
  }
  return ok;
}

/**
 * Outbox relay: move committed events into the queue. FOR UPDATE SKIP LOCKED
 * lets several workers relay in parallel without sending a row twice; if
 * enqueueing fails the transaction rolls back and the rows are retried.
 */
export async function relayOutbox(batch = 200): Promise<number> {
  return withTx(async (tx) => {
    const r = await tx.query(`SELECT id, topic, key, payload FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [batch]);
    if (!r.rowCount) return 0;
    for (const e of r.rows) {
      switch (e.topic) {
        case 'order.ready':
        case 'order.redispatch':
          await enqueueDispatch(e.key, { reason: e.topic });
          break;
        case 'rider.freed': {
          const loc = await readRiderLoc(e.key);
          if (loc) await kickWaitingOrdersNear(loc, 'rider_freed');
          break;
        }
        default:
          break;
      }
    }
    await tx.query(`UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])`, [r.rows.map((x) => x.id)]);
    return r.rowCount ?? 0;
  });
}

/** Every 30 s: persist latest rider positions in one batched UPDATE (Postgres never sees per-ping writes). */
export async function snapshotRiderPositions(): Promise<number> {
  const ids = (await redis.zrange(K.lastSeen, 0, -1)) as string[];
  if (!ids.length) return 0;
  const lats: number[] = [];
  const lngs: number[] = [];
  const seen: Date[] = [];
  const keep: string[] = [];
  const pipe = redis.pipeline();
  for (const id of ids) pipe.hmget(K.riderLoc(id), 'lat', 'lng', 'ts');
  const res = (await pipe.exec()) ?? [];
  res.forEach(([err, v], i) => {
    const [lat, lng, ts] = (v as (string | null)[]) ?? [];
    if (err || !lat || !lng || !ts) return;
    keep.push(ids[i]!);
    lats.push(Number(lat));
    lngs.push(Number(lng));
    seen.push(new Date(Number(ts)));
  });
  if (!keep.length) return 0;
  await pool.query(
    `UPDATE riders r SET last_lat = v.lat, last_lng = v.lng, last_seen_at = v.seen
       FROM unnest($1::uuid[], $2::float8[], $3::float8[], $4::timestamptz[]) AS v(id, lat, lng, seen) WHERE r.id = v.id`,
    [keep, lats, lngs, seen],
  );
  return keep.length;
}

/** History writer: drain the capped location stream into Postgres in bulk. */
const HISTORY_CURSOR = `${config.redisPrefix}:history:cursor`;
export async function writeLocationHistory(max = 5000): Promise<number> {
  const from = (await redis.get(HISTORY_CURSOR)) ?? '0-0';
  const rows = (await redis.xrange(K.locStream, `(${from}`, '+', 'COUNT', max)) as [string, string[]][];
  if (!rows.length) return 0;
  const rid: string[] = [];
  const ts: Date[] = [];
  const lat: number[] = [];
  const lng: number[] = [];
  const spd: (number | null)[] = [];
  const hdg: (number | null)[] = [];
  for (const [, f] of rows) {
    const m: Record<string, string> = {};
    for (let i = 0; i < f.length; i += 2) m[f[i]!] = f[i + 1]!;
    rid.push(m.r!);
    ts.push(new Date(Number(m.ts)));
    lat.push(Number(m.lat));
    lng.push(Number(m.lng));
    spd.push(m.s ? Number(m.s) : null);
    hdg.push(m.h ? Number(m.h) : null);
  }
  await pool.query(
    `INSERT INTO rider_location_history (rider_id, ts, lat, lng, speed, heading) SELECT * FROM unnest($1::uuid[], $2::timestamptz[], $3::float8[], $4::float8[], $5::real[], $6::real[])`,
    [rid, ts, lat, lng, spd, hdg],
  );
  await redis.set(HISTORY_CURSOR, rows[rows.length - 1]![0]);
  return rows.length;
}

/** Rebuild rider -> open orders sets from Postgres (self-heals after a Redis flush). */
export async function rebuildRiderOrderSets(): Promise<void> {
  const r = await pool.query(`SELECT rider_id, array_agg(id) AS ids FROM orders WHERE status IN ('READY','PICKED_UP') AND rider_id IS NOT NULL GROUP BY rider_id`);
  const pipe = redis.pipeline();
  for (const row of r.rows) {
    pipe.del(K.riderOrders(row.rider_id));
    pipe.sadd(K.riderOrders(row.rider_id), ...row.ids);
  }
  await pipe.exec();
}

export async function purgeOld(): Promise<void> {
  await pool.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'`);
  await pool.query(`DELETE FROM outbox WHERE published_at < now() - interval '1 hour'`);
}

/** Run fn on only one worker at a time (singleton loops). */
export async function asLeader(name: string, ttlMs: number, fn: () => Promise<unknown>): Promise<void> {
  const key = `${config.redisPrefix}:leader:${name}`;
  const ok = await redis.set(key, process.pid.toString(), 'PX', ttlMs, 'NX');
  if (!ok) return;
  try {
    await fn();
  } finally {
    await redis.del(key).catch(() => {});
  }
}
