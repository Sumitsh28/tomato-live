import { pool, withTx, isUniqueViolation } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { enqueueDispatch, enqueueOfferTimeout } from '../../infra/queue.ts';
import { offersCounter, readyToOffer } from '../../infra/metrics.ts';
import { logger } from '../../infra/logger.ts';
import { config } from '../../config/index.ts';
import { newId } from '../../common/ids.ts';
import { haversine, type LatLng } from '../../common/geo.ts';
import { blendedSpeedKmh, travelSeconds, PICKUP_HANDOVER_S } from '../tracking/eta.ts';
import { publishOrderEvent, publishRiderEvent } from '../tracking/events.ts';
import { insertOrderEvent } from '../orders/service.ts';
import { planBatch, NORMAL_LIMITS, SURGE_LIMITS } from './batching.ts';
import { surgeFactorAt, riderMultiplier } from './surge.ts';

export type Candidate = {
  riderId: string;
  pos: LatLng;
  distM: number;
  cost: number; // estimated seconds until the new order reaches its customer (+ penalties)
  batchWith: string | null;
  plan?: unknown;
};

export type DispatchResult =
  | { outcome: 'offered'; offerId: string; riderId: string; batchWith: string | null }
  | { outcome: 'skipped'; why: string }
  | { outcome: 'no_candidates'; retryInMs: number };

type OrderForDispatch = {
  id: string;
  status: string;
  rider_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  ready_at: Date | null;
  accepted_at: Date | null;
  prep_seconds: number;
  dispatch_attempts: number;
};

/**
 * Dispatch one order: find the best available rider near the restaurant and
 * create a PENDING offer. Safe to run concurrently and repeatedly for the same
 * order: correctness comes from the database (row lock + partial unique
 * indexes), the Redis lock only avoids duplicate work.
 */
export async function dispatchOrder(orderId: string): Promise<DispatchResult> {
  const lockKey = K.dispatchLock(orderId);
  const token = newId();
  const got = await redis.set(lockKey, token, 'PX', 5000, 'NX');
  if (!got) return { outcome: 'skipped', why: 'locked' };
  try {
    return await dispatchLocked(orderId);
  } finally {
    // release only our own lock
    await redis.eval(`if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`, 1, lockKey, token).catch(() => {});
  }
}

async function dispatchLocked(orderId: string): Promise<DispatchResult> {
  const r = await pool.query<OrderForDispatch & { has_pending: boolean }>(
    `SELECT o.id, o.status, o.rider_id, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, o.ready_at, o.accepted_at, o.prep_seconds, o.dispatch_attempts,
            EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING') AS has_pending
       FROM orders o WHERE o.id = $1`,
    [orderId],
  );
  const o = r.rows[0];
  if (!o) return { outcome: 'skipped', why: 'not_found' };
  if (o.status !== 'READY' || o.rider_id) return { outcome: 'skipped', why: 'not_dispatchable' };
  if (o.has_pending) return { outcome: 'skipped', why: 'offer_pending' };

  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  const surge = await surgeFactorAt(pickup);
  const inSurge = surge >= 2;

  // Riders recently offered this order are skipped, so it moves on to the next
  // rider; after a while they become eligible again (better than no rider).
  const tried = await pool.query(`SELECT DISTINCT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - make_interval(secs => $2)`, [orderId, config.rejectRetryAfterSeconds]);
  const triedSet = new Set(tried.rows.map((x) => x.rider_id as string));

  const radii = inSurge ? [...config.dispatchRadiiKm, Math.max(...config.dispatchRadiiKm) * 1.5] : config.dispatchRadiiKm;
  const seen = new Set<string>();
  for (const radius of radii) {
    const cands = await findCandidates(o, pickup, drop, radius, triedSet, seen, inSurge);
    for (const c of cands.slice(0, 6)) {
      const { res, offerId } = await createOffer(o, c, surge);
      if (res === 'created') return { outcome: 'offered', offerId, riderId: c.riderId, batchWith: c.batchWith };
      if (res === 'order_taken') return { outcome: 'skipped', why: 'order_taken' };
      // rider_busy: another worker just offered this rider something -> next candidate
    }
  }

  // Nobody available: back off and retry. Never give up while the order is READY.
  const n = await redis.incr(`${lockKeyBase(orderId)}:empty`);
  await redis.expire(`${lockKeyBase(orderId)}:empty`, 3600);
  const retryInMs = Math.min(15_000, 1000 * 2 ** Math.min(4, n - 1));
  const stalled = o.ready_at && Date.now() - new Date(o.ready_at).getTime() > 120_000;
  await pool.query(
    `UPDATE orders SET dispatch_status = $2, next_dispatch_at = now() + make_interval(secs => $3) WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
    [orderId, stalled ? 'STALLED' : 'UNASSIGNED', retryInMs / 1000],
  );
  await enqueueDispatch(orderId, { delayMs: retryInMs, reason: 'retry_no_candidates' });
  return { outcome: 'no_candidates', retryInMs };
}

const lockKeyBase = (id: string) => `${config.redisPrefix}:dispatch:${id}`;

async function findCandidates(o: OrderForDispatch, pickup: LatLng, drop: LatLng, radiusKm: number, tried: Set<string>, seen: Set<string>, inSurge: boolean): Promise<Candidate[]> {
  const raw = (await redis.geosearch(K.geoOnline, 'FROMLONLAT', pickup.lng, pickup.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 60, 'WITHCOORD', 'WITHDIST')) as [string, string, [string, string]][];
  const fresh = raw.filter(([id]) => !tried.has(id) && !seen.has(id));
  for (const [id] of fresh) seen.add(id);
  if (!fresh.length) return [];

  const ids = fresh.map(([id]) => id);
  // The exact 60 s offline rule, independent of when the sweeper last ran.
  const scores = (await redis.zmscore(K.lastSeen, ...ids)) as (string | null)[];
  const now = Date.now();
  const alive = new Set(ids.filter((_, i) => scores[i] !== null && now - Number(scores[i]) <= config.riderOfflineSeconds * 1000));

  const rows = await pool.query(
    `SELECT r.id, r.capacity, r.active_orders, r.status,
            EXISTS (SELECT 1 FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING') AS has_pending
       FROM riders r WHERE r.id = ANY($1::uuid[])`,
    [[...alive]],
  );
  const eligible = rows.rows.filter((x) => x.status !== 'SUSPENDED' && x.active_orders < x.capacity && !x.has_pending);
  if (!eligible.length) return [];

  const loadedIds = eligible.filter((x) => x.active_orders > 0).map((x) => x.id);
  const carrying = new Map<string, { id: string; status: 'READY' | 'PICKED_UP'; pickup: LatLng; drop: LatLng }[]>();
  if (loadedIds.length) {
    const cur = await pool.query(`SELECT id, rider_id, status, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders WHERE rider_id = ANY($1::uuid[]) AND status IN ('READY','PICKED_UP')`, [loadedIds]);
    for (const c of cur.rows) {
      const arr = carrying.get(c.rider_id) ?? [];
      arr.push({ id: c.id, status: c.status, pickup: { lat: c.pickup_lat, lng: c.pickup_lng }, drop: { lat: c.drop_lat, lng: c.drop_lng } });
      carrying.set(c.rider_id, arr);
    }
  }

  const posById = new Map(fresh.map(([id, dist, [lng, lat]]) => [id, { pos: { lat: Number(lat), lng: Number(lng) }, distM: Number(dist) * 1000 }]));
  const kmh = blendedSpeedKmh(null);
  const prepLeft = o.accepted_at ? Math.max(0, o.prep_seconds - (now - new Date(o.accepted_at).getTime()) / 1000) : 0;
  const pickToDrop = travelSeconds(pickup, drop, kmh);
  const limits = inSurge ? SURGE_LIMITS : NORMAL_LIMITS;

  const out: Candidate[] = [];
  for (const e of eligible) {
    const g = posById.get(e.id)!;
    const toPickup = travelSeconds(g.pos, pickup, kmh);
    const open = carrying.get(e.id) ?? [];
    if (open.length === 0) {
      out.push({ riderId: e.id, pos: g.pos, distM: g.distM, cost: Math.max(toPickup, prepLeft) + PICKUP_HANDOVER_S + pickToDrop, batchWith: null });
      continue;
    }
    if (!config.featureBatching) {
      // Capacity allows it; without batching logic just penalise a busy rider.
      out.push({ riderId: e.id, pos: g.pos, distM: g.distM, cost: Math.max(toPickup, prepLeft) + PICKUP_HANDOVER_S + pickToDrop + 600, batchWith: null });
      continue;
    }
    if (open.length > 1) continue; // only 2-order batches
    const ex = open[0]!;
    const plan = planBatch(g.pos, ex, { pickup, drop }, kmh, limits);
    if (!plan.feasible) continue;
    // Cost = when the new customer gets food, plus half the delay we cause the existing customer.
    out.push({ riderId: e.id, pos: g.pos, distM: g.distM, cost: plan.newDeliveredInS + 0.5 * plan.existingDelayS, batchWith: ex.id, plan });
  }
  return out.sort((a, b) => a.cost - b.cost);
}

/** Insert the offer under the order's row lock. Returns why it failed, if it did. */
async function createOffer(o: OrderForDispatch, c: Candidate, surge: number): Promise<{ res: 'created' | 'rider_busy' | 'order_taken'; offerId: string }> {
  const offerId = newId();
  const r = (res: 'created' | 'rider_busy' | 'order_taken') => ({ res, offerId });
  try {
    const created = await withTx(async (tx) => {
      const cur = await tx.query(`SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`, [o.id]);
      if (cur.rows[0]?.status !== 'READY' || cur.rows[0]?.rider_id) return false;
      const ins = await tx.query(
        `INSERT INTO offers (id, order_id, rider_id, attempt_no, batch_with, surge_factor, distance_m, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8)) RETURNING expires_at`,
        [offerId, o.id, c.riderId, o.dispatch_attempts + 1, c.batchWith, riderMultiplier(surge), Math.round(c.distM), config.offerTimeoutSeconds],
      );
      await tx.query(`UPDATE orders SET dispatch_status = 'OFFERED', dispatch_attempts = dispatch_attempts + 1, next_dispatch_at = NULL WHERE id = $1`, [o.id]);
      await insertOrderEvent(tx, o.id, 'offer.created', null, null, null, { offer_id: offerId, rider_id: c.riderId, batch_with: c.batchWith, distance_m: Math.round(c.distM) });
      return ins.rows[0].expires_at as Date;
    });
    if (!created) return r('order_taken');
    offersCounter.inc({ event: 'created' });
    if (o.dispatch_attempts === 0 && o.ready_at) readyToOffer.observe((Date.now() - new Date(o.ready_at).getTime()) / 1000);
    await redis.del(`${lockKeyBase(o.id)}:empty`);
    await enqueueOfferTimeout(offerId, config.offerTimeoutSeconds * 1000 + 250);
    void publishRiderEvent(c.riderId, 'offer', {
      offer_id: offerId,
      order_id: o.id,
      expires_at: new Date(created).toISOString(),
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      drop: { lat: o.drop_lat, lng: o.drop_lng },
      batch_with: c.batchWith,
      surge_multiplier: riderMultiplier(surge),
    });
    void publishOrderEvent(o.id, 'dispatch', { dispatch_status: 'OFFERED', attempt: o.dispatch_attempts + 1 });
    return r('created');
  } catch (err) {
    if (isUniqueViolation(err, 'offers_one_pending_per_rider')) return r('rider_busy');
    if (isUniqueViolation(err, 'offers_one_pending_per_order')) return r('order_taken');
    throw err;
  }
}

/**
 * Offer timeout (delayed job, 30 s). Same lock order as accept (order, then
 * offer): if the accept committed first this updates 0 rows and does nothing.
 */
export async function expireOffer(offerId: string): Promise<boolean> {
  const res = await withTx(async (tx) => {
    const ref = await tx.query(`SELECT order_id FROM offers WHERE id = $1`, [offerId]);
    if (!ref.rowCount) return null;
    const orderId = ref.rows[0].order_id as string;
    await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const up = await tx.query(`UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1 AND status = 'PENDING' RETURNING rider_id`, [offerId]);
    if (!up.rowCount) return null;
    await tx.query(`UPDATE orders SET dispatch_status = 'UNASSIGNED', next_dispatch_at = now() WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`, [orderId]);
    await insertOrderEvent(tx, orderId, 'offer.expired', null, null, null, { offer_id: offerId, rider_id: up.rows[0].rider_id });
    return { orderId, riderId: up.rows[0].rider_id as string };
  });
  if (!res) return false;
  offersCounter.inc({ event: 'expired' });
  void publishRiderEvent(res.riderId, 'offer_expired', { offer_id: offerId, order_id: res.orderId });
  await enqueueDispatch(res.orderId, { reason: 'offer_expired' });
  return true;
}

/** Safety net for lost delayed jobs: expire any PENDING offer past its deadline. */
export async function sweepExpiredOffers(): Promise<number> {
  const r = await pool.query(`SELECT id FROM offers WHERE status = 'PENDING' AND expires_at < now() - interval '1 second' LIMIT 500`);
  let n = 0;
  for (const row of r.rows) if (await expireOffer(row.id).catch((err) => (logger.warn({ err }, 'expire failed'), false))) n++;
  return n;
}

/** Safety net for lost dispatch jobs: READY orders with no rider and no live offer. */
export async function reconcileReadyOrders(): Promise<number> {
  const r = await pool.query(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND (o.next_dispatch_at IS NULL OR o.next_dispatch_at <= now() - interval '1 second')
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.ready_at LIMIT 300`,
  );
  await Promise.all(r.rows.map((x) => enqueueDispatch(x.id, { reason: 'reconcile' })));
  return r.rowCount ?? 0;
}

export function distanceM(a: LatLng, b: LatLng) {
  return haversine(a, b);
}
