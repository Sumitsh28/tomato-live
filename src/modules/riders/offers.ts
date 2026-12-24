import { pool, withTx } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { writeOutbox } from '../../infra/outbox.ts';
import { cancelOfferTimeout, enqueueDispatch } from '../../infra/queue.ts';
import { offersCounter } from '../../infra/metrics.ts';
import { logger } from '../../infra/logger.ts';
import { AppError, E } from '../../common/errors.ts';
import { newId } from '../../common/ids.ts';
import { insertOrderEvent, toOrderJson, recordAssignmentMetric, batchFirstDrop, liveEta, type OrderRow } from '../orders/service.ts';
import { publishOrderEvent, publishRiderEvent } from '../tracking/events.ts';
import { writeTrackSnapshot } from '../tracking/eta.ts';

export async function listOffers(riderId: string) {
  const r = await pool.query(
    `SELECT f.id, f.order_id, f.expires_at, f.created_at, f.surge_factor, f.batch_with, f.distance_m,
            EXTRACT(EPOCH FROM (f.expires_at - now())) AS expires_in,
            o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, o.total, o.currency, o.restaurant_id
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`,
    [riderId],
  );
  return {
    offers: r.rows.map((x) => ({
      offer_id: x.id,
      order_id: x.order_id,
      status: 'PENDING',
      expires_at: new Date(x.expires_at).toISOString(),
      expires_in_seconds: Math.max(0, Math.floor(Number(x.expires_in))),
      restaurant_id: x.restaurant_id,
      pickup: { lat: x.pickup_lat, lng: x.pickup_lng },
      drop: { lat: x.drop_lat, lng: x.drop_lng },
      distance_to_pickup_m: x.distance_m,
      order_total: Number(x.total),
      currency: x.currency,
      surge_multiplier: Number(x.surge_factor),
      batch_with: x.batch_with,
    })),
  };
}

type AcceptOutcome =
  | { kind: 'accepted'; order: OrderRow; offerId: string; idempotent: boolean; batchPartner: string | null }
  | { kind: 'expired'; orderId: string; expiredAt: string };

/**
 * Accept an offer. One short transaction; lock order: orders -> offers -> riders.
 * Five independent guards make a double assignment impossible:
 *   1. SELECT ... FOR UPDATE on the order row serialises everyone touching it
 *   2. UPDATE orders ... WHERE rider_id IS NULL (compare-and-set, rechecked after lock wait)
 *   3. partial unique index: one ACCEPTED offer per order
 *   4. CHECK (active_orders <= capacity) on riders
 *   5. offers expire on the DATABASE clock: expires_at > now() inside the statement
 */
export async function acceptOffer(riderId: string, offerId: string) {
  const out = await withTx<AcceptOutcome>(async (tx) => {
    const ref = await tx.query(`SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2`, [offerId, riderId]);
    if (!ref.rowCount) throw E.notFound('Offer'); // someone else's offer looks the same as no offer
    const orderId = ref.rows[0].order_id as string;

    const ord = await tx.query<OrderRow>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const o = ord.rows[0]!;
    const off = await tx.query(`SELECT *, (expires_at <= now()) AS is_expired, now() AS db_now FROM offers WHERE id = $1 FOR UPDATE`, [offerId]);
    const f = off.rows[0];

    if (f.status === 'ACCEPTED' && o.rider_id === riderId) {
      return { kind: 'accepted', order: o, offerId, idempotent: true, batchPartner: null }; // network retry of a success
    }
    if (f.status === 'EXPIRED') {
      throw new AppError(409, 'OFFER_EXPIRED', 'This offer expired and has moved to another rider', { order_id: orderId, expired_at: new Date(f.expires_at).toISOString() });
    }
    if (f.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `This offer is ${f.status.toLowerCase()}`, { order_id: orderId, offer_status: f.status });
    }
    if (f.is_expired) {
      // Timeout job hasn't run yet; the DB clock still says it is over. Record it and move on.
      await tx.query(`UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1 AND status = 'PENDING'`, [offerId]);
      await tx.query(`UPDATE orders SET dispatch_status = 'UNASSIGNED', next_dispatch_at = now() WHERE id = $1 AND rider_id IS NULL AND status = 'READY'`, [orderId]);
      await writeOutbox(tx, 'order.redispatch', orderId, { orderId, reason: 'late_accept' });
      return { kind: 'expired', orderId, expiredAt: new Date(f.expires_at).toISOString() };
    }
    if (o.status !== 'READY' || o.rider_id !== null) {
      await tx.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE id = $1`, [offerId]);
      throw new AppError(409, 'ORDER_NOT_AVAILABLE', o.rider_id ? 'This order already has a rider' : `This order is ${o.status} and can no longer be accepted`, { order_id: orderId, order_status: o.status });
    }

    const cap = await tx.query(`UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND status <> 'SUSPENDED' AND active_orders < capacity RETURNING active_orders, capacity`, [riderId]);
    if (!cap.rowCount) {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'You are already carrying as many orders as you can', { order_id: orderId });
    }

    const acc = await tx.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1 AND status = 'PENDING' AND expires_at > now()`, [offerId]);
    if (acc.rowCount !== 1) throw new AppError(409, 'OFFER_EXPIRED', 'This offer expired', { order_id: orderId });

    // Batch: if this offer was made to ride along with another open order of this rider.
    let batchId: string | null = null;
    let batchPartner: string | null = null;
    if (f.batch_with) {
      const partner = await tx.query(`SELECT id, batch_id FROM orders WHERE id = $1 AND rider_id = $2 AND status IN ('READY','PICKED_UP')`, [f.batch_with, riderId]);
      if (partner.rowCount) {
        batchId = partner.rows[0].batch_id ?? newId();
        batchPartner = partner.rows[0].id;
        await tx.query(`UPDATE orders SET batch_id = $2 WHERE id = $1`, [batchPartner, batchId]);
      }
    }

    const upd = await tx.query<OrderRow>(
      `UPDATE orders SET rider_id = $2, dispatch_status = 'ASSIGNED', assigned_at = now(), next_dispatch_at = NULL, batch_id = COALESCE($3, batch_id), updated_at = now(), version = version + 1
        WHERE id = $1 AND rider_id IS NULL AND status = 'READY' RETURNING *`,
      [orderId, riderId, batchId],
    );
    if (upd.rowCount !== 1) throw new AppError(409, 'ORDER_NOT_AVAILABLE', 'This order already has a rider', { order_id: orderId });

    await insertOrderEvent(tx, orderId, 'rider.assigned', null, null, { role: 'rider', id: riderId }, { offer_id: offerId, batch_id: batchId });
    await writeOutbox(tx, 'order.assigned', orderId, { orderId, riderId });
    return { kind: 'accepted', order: upd.rows[0]!, offerId, idempotent: false, batchPartner };
  });

  if (out.kind === 'expired') {
    offersCounter.inc({ event: 'late_accept' });
    void enqueueDispatch(out.orderId, { reason: 'late_accept' }).catch(() => {});
    throw new AppError(409, 'OFFER_EXPIRED', 'This offer expired and has moved to another rider', { order_id: out.orderId, expired_at: out.expiredAt });
  }

  const o = out.order;
  if (!out.idempotent) {
    offersCounter.inc({ event: 'accepted' });
    await recordAssignmentMetric(o);
    try {
      await redis.sadd(K.riderOrders(riderId), o.id);
      await cancelOfferTimeout(offerId);
      await writeTrackSnapshot(o, await batchFirstDrop(o));
      const eta = await liveEta(o);
      await publishOrderEvent(o.id, 'rider_assigned', { status: o.status, rider_id: riderId, batch_id: o.batch_id, eta });
    } catch (err) {
      logger.warn({ err, orderId: o.id }, 'post-accept side effects failed');
    }
  }
  return { offer_id: offerId, order_id: o.id, status: 'ACCEPTED', idempotent_replay: out.idempotent, order: toOrderJson(o) };
}

export async function rejectOffer(riderId: string, offerId: string) {
  const r = await pool.query(`UPDATE offers SET status = 'REJECTED', responded_at = now() WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' RETURNING order_id`, [offerId, riderId]);
  if (!r.rowCount) {
    const ex = await pool.query(`SELECT status FROM offers WHERE id = $1 AND rider_id = $2`, [offerId, riderId]);
    if (!ex.rowCount) throw E.notFound('Offer');
    throw new AppError(409, 'OFFER_NOT_PENDING', `This offer is ${String(ex.rows[0].status).toLowerCase()}`);
  }
  const orderId = r.rows[0].order_id as string;
  await pool.query(`UPDATE orders SET dispatch_status = 'UNASSIGNED', next_dispatch_at = now() WHERE id = $1 AND rider_id IS NULL AND status = 'READY'`, [orderId]);
  offersCounter.inc({ event: 'rejected' });
  await cancelOfferTimeout(offerId);
  await enqueueDispatch(orderId, { reason: 'rejected' });
  return { offer_id: offerId, order_id: orderId, status: 'REJECTED' };
}

/** Rider ends their shift: leave the geo index and give back any pending offer. */
export async function goOffline(riderId: string) {
  await redis.multi().zrem(K.geoOnline, riderId).zrem(K.lastSeen, riderId).exec();
  await pool.query(`UPDATE riders SET status = 'OFFLINE' WHERE id = $1 AND status = 'ONLINE'`, [riderId]);
  const r = await pool.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE rider_id = $1 AND status = 'PENDING' RETURNING order_id`, [riderId]);
  for (const row of r.rows) await enqueueDispatch(row.order_id, { reason: 'rider_offline' });
  await publishRiderEvent(riderId, 'shift', { online: false });
  return { online: false, released_offers: r.rowCount ?? 0 };
}
