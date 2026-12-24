import { pool, withTx, type Tx } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { writeOutbox } from '../../infra/outbox.ts';
import { readyToAssigned } from '../../infra/metrics.ts';
import { logger } from '../../infra/logger.ts';
import { config } from '../../config/index.ts';
import type { Principal } from '../../common/auth.ts';
import { AppError, E } from '../../common/errors.ts';
import { canonicalJson, newId, sha256 } from '../../common/ids.ts';
import { haversine } from '../../common/geo.ts';
import { normalizeCreateOrder, priceOrder } from './normalize.ts';
import { checkTransition, EDGES, type OrderStatus } from './stateMachine.ts';
import { publishOrderEvent } from '../tracking/events.ts';
import { computeEta, readRiderLoc, readTrackSnapshot, smoothEta, writeTrackSnapshot, travelSeconds, zoneSpeedKmh, PICKUP_HANDOVER_S, DROP_HANDOVER_S } from '../tracking/eta.ts';

export type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: string;
  refund_required: boolean;
  total: number;
  currency: string;
  items: any[];
  notes: string | null;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  rider_id: string | null;
  batch_id: string | null;
  dispatch_status: string;
  dispatch_attempts: number;
  prep_seconds: number;
  promised_at: Date | null;
  cancel_reason: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
};

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

/** Public order JSON. Always includes id, status and total (the evaluator's contract). */
export function toOrderJson(o: OrderRow, extra: Record<string, unknown> = {}) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    currency: o.currency,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    dispatch_status: o.dispatch_status,
    batch_id: o.batch_id,
    items: o.items,
    notes: o.notes,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    refund_required: o.refund_required,
    cancel_reason: o.cancel_reason,
    promised_at: iso(o.promised_at),
    created_at: iso(o.created_at),
    updated_at: iso(o.updated_at),
    accepted_at: iso(o.accepted_at),
    ready_at: iso(o.ready_at),
    assigned_at: iso(o.assigned_at),
    picked_up_at: iso(o.picked_up_at),
    delivered_at: iso(o.delivered_at),
    cancelled_at: iso(o.cancelled_at),
    version: o.version,
    ...extra,
  };
}

export async function insertOrderEvent(tx: Tx, orderId: string, type: string, from: string | null, to: string | null, actor: { role: string; id: string } | null, data: Record<string, unknown> = {}) {
  await tx.query(`INSERT INTO order_events (order_id, type, from_status, to_status, actor_role, actor_id, data) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
    orderId,
    type,
    from,
    to,
    actor?.role ?? 'system',
    actor?.id ?? null,
    data,
  ]);
}

// ---------------------------------------------------------------- create

export async function createOrder(p: Principal, idemKey: string | undefined, body: unknown): Promise<{ order: ReturnType<typeof toOrderJson>; replayed: boolean }> {
  if (p.role !== 'customer') throw E.forbidden('Only customers can place orders');
  if (typeof idemKey !== 'string' || idemKey.trim() === '') throw E.badRequest('IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required');
  const key = idemKey.trim();
  if (key.length > 255) throw E.badRequest('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be at most 255 characters');

  // Validate fully BEFORE touching the idempotency table: a rejected request
  // stores nothing, so a corrected retry with the same key succeeds.
  const n = normalizeCreateOrder(body);
  const requestHash = sha256(canonicalJson(body));

  const rest = await pool.query(`SELECT id, lat, lng, is_open, avg_prep_seconds, menu FROM restaurants WHERE id = $1`, [n.restaurant_id]);
  if (!rest.rowCount) throw E.notFound('Restaurant');
  const r = rest.rows[0];
  if (!r.is_open) throw E.conflict('RESTAURANT_CLOSED', 'The restaurant is not accepting orders right now');

  let drop = n.drop;
  if (!drop) {
    const c = await pool.query(`SELECT default_lat, default_lng FROM customers WHERE id = $1`, [p.sub]);
    if (c.rows[0]?.default_lat != null) drop = { lat: c.rows[0].default_lat, lng: c.rows[0].default_lng };
  }
  if (!drop) throw E.validation('A delivery location (lat, lng) is required', { field: 'delivery' });
  if (haversine({ lat: r.lat, lng: r.lng }, drop) > 50_000) throw E.validation('Delivery location is too far from the restaurant (max 50 km)', { field: 'delivery' });

  const menu = r.menu && typeof r.menu === 'object' ? (r.menu as Record<string, number>) : null;
  const { items, total } = priceOrder(n, menu);

  const result = await withTx(async (tx) => {
    // The unique key IS the lock: a concurrent request with the same key waits
    // here until the first commits, then gets DO NOTHING and reads its result.
    const ins = await tx.query(
      `INSERT INTO idempotency_keys (customer_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING customer_id`,
      [p.sub, key, requestHash],
    );
    if (!ins.rowCount) {
      const ex = await tx.query(`SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id = $1 AND key = $2`, [p.sub, key]);
      return { replayOf: ex.rows[0] as { request_hash: string; order_id: string | null } };
    }
    const id = newId();
    const o = await tx.query<OrderRow>(
      `INSERT INTO orders (id, customer_id, restaurant_id, total, currency, items, notes, pickup_lat, pickup_lng, drop_lat, drop_lng, prep_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [id, p.sub, n.restaurant_id, total, n.currency, JSON.stringify(items), n.notes, r.lat, r.lng, drop.lat, drop.lng, r.avg_prep_seconds],
    );
    await tx.query(`UPDATE idempotency_keys SET order_id = $3, response_code = 201 WHERE customer_id = $1 AND key = $2`, [p.sub, key, id]);
    await insertOrderEvent(tx, id, 'order.created', null, 'PLACED', { role: p.role, id: p.sub }, { total });
    return { order: o.rows[0]! };
  });

  if ('replayOf' in result) {
    const ex = result.replayOf!;
    if (ex.request_hash !== requestHash) {
      throw E.unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
    }
    if (!ex.order_id) throw E.conflict('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed');
    const o = await pool.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [ex.order_id]);
    return { order: toOrderJson(o.rows[0]!), replayed: true };
  }

  const o = result.order;
  await writeTrackSnapshot(o).catch(() => {});
  void publishOrderEvent(o.id, 'status', { status: 'PLACED', payment_status: o.payment_status });
  return { order: toOrderJson(o), replayed: false };
}

// ---------------------------------------------------------------- transitions

function promisedAt(o: OrderRow, now = Date.now()): Date {
  const travel = travelSeconds({ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.drop_lat, lng: o.drop_lng }, zoneSpeedKmh());
  const secs = o.prep_seconds + 180 /* typical dispatch */ + PICKUP_HANDOVER_S + travel + DROP_HANDOVER_S + 300 /* buffer */;
  return new Date(now + secs * 1000);
}

export type TransitionResult = { order: OrderRow; from: OrderStatus; releasedRider: string | null; noop?: boolean };

/**
 * The single code path that changes orders.status. Locks the order row,
 * validates the edge + actor, applies side effects (capacity release, offer
 * cancellation, outbox events) in the same transaction.
 * Lock order everywhere: orders -> offers -> riders (prevents deadlocks).
 */
export async function transitionOrder(orderId: string, to: OrderStatus, actor: Principal | null, opts: { reason?: string; system?: boolean } = {}): Promise<TransitionResult> {
  const res = await withTx(async (tx) => {
    const cur = await tx.query<OrderRow>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    if (!cur.rowCount) throw E.notFound('Order');
    const o = cur.rows[0]!;

    if (actor) {
      assertCanSee(o, actor, { forWrite: true });
      // Auto-accept mode: a restaurant "accept" on an order payment already accepted is a no-op.
      if (config.autoAcceptOnPayment && to === 'ACCEPTED' && o.status === 'ACCEPTED' && (actor.role === 'admin' || actor.sub === o.restaurant_id)) {
        return { order: o, from: o.status, releasedRider: null, noop: true } as TransitionResult;
      }
      checkTransition(o, to, actor);
    } else if (!opts.system) {
      throw E.forbidden();
    } else if (!EDGES[o.status].includes(to)) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move order from ${o.status} to ${to}`, { from: o.status, to, allowed: EDGES[o.status] });
    }

    if (to === 'PICKED_UP' && config.pickupGeofenceMeters > 0 && actor?.role === 'rider') {
      const loc = await readRiderLoc(actor.sub);
      if (!loc || haversine(loc, { lat: o.pickup_lat, lng: o.pickup_lng }) > config.pickupGeofenceMeters) {
        throw E.conflict('NOT_AT_RESTAURANT', `Rider must be within ${config.pickupGeofenceMeters} m of the restaurant to pick up`);
      }
    }

    const sets: string[] = ['status = $2', 'updated_at = now()', 'version = version + 1'];
    const params: unknown[] = [orderId, to];
    const add = (frag: string, v?: unknown) => {
      if (v !== undefined) {
        params.push(v);
        sets.push(frag.replace('?', `$${params.length}`));
      } else sets.push(frag);
    };
    let releasedRider: string | null = null;

    switch (to) {
      case 'ACCEPTED':
        add('accepted_at = now()');
        add('promised_at = ?', promisedAt(o));
        break;
      case 'READY':
        add('ready_at = now()');
        add(`dispatch_status = 'UNASSIGNED'`);
        add('next_dispatch_at = now()');
        break;
      case 'PICKED_UP':
        add('picked_up_at = now()');
        break;
      case 'DELIVERED':
        add('delivered_at = now()');
        break;
      case 'CANCELLED':
        add('cancelled_at = now()');
        add('cancel_reason = ?', (opts.reason ?? `cancelled by ${actor?.role ?? 'system'}`).slice(0, 300));
        add('next_dispatch_at = NULL');
        if (o.payment_status === 'PAID') add('refund_required = true');
        break;
    }

    const upd = await tx.query<OrderRow>(`UPDATE orders SET ${sets.join(', ')} WHERE id = $1 AND status = '${o.status}' RETURNING *`, params);
    if (!upd.rowCount) throw E.conflict('CONFLICT', 'The order changed concurrently, retry');
    const updated = upd.rows[0]!;

    if (to === 'CANCELLED') {
      await tx.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status IN ('PENDING')`, [orderId]);
      if (o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP')) {
        await tx.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'ACCEPTED'`, [orderId]);
        await tx.query(`UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1 AND active_orders > 0`, [o.rider_id]);
        releasedRider = o.rider_id;
      }
    }
    if (to === 'DELIVERED' && o.rider_id) {
      await tx.query(`UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1 AND active_orders > 0`, [o.rider_id]);
      releasedRider = o.rider_id;
    }

    if (to === 'READY') await writeOutbox(tx, 'order.ready', orderId, { orderId });
    if (releasedRider) await writeOutbox(tx, 'rider.freed', releasedRider, { riderId: releasedRider, orderId });

    await insertOrderEvent(tx, orderId, 'status.changed', o.status, to, actor ? { role: actor.role, id: actor.sub } : null, opts.reason ? { reason: opts.reason } : {});
    return { order: updated, from: o.status, releasedRider } as TransitionResult;
  });

  if (!res.noop) await afterTransition(res);
  return res;
}

/** Post-commit side effects: caches, realtime events. Best effort. */
async function afterTransition({ order: o, from, releasedRider }: TransitionResult) {
  try {
    if (releasedRider) await redis.srem(K.riderOrders(releasedRider), o.id);
    await writeTrackSnapshot(o, await batchFirstDrop(o));
    if (o.status === 'DELIVERED' && o.batch_id) await refreshBatchPartner(o);
    if (o.status === 'DELIVERED' && o.ready_at && o.assigned_at) {
      /* metrics recorded at assignment time */
    }
    const eta = await liveEta(o);
    await publishOrderEvent(o.id, 'status', { status: o.status, from, rider_id: o.rider_id, payment_status: o.payment_status, eta, at: new Date().toISOString() });
    if (o.status === 'DELIVERED' || o.status === 'CANCELLED') {
      await publishOrderEvent(o.id, 'end', { status: o.status });
    }
  } catch (err) {
    logger.warn({ err, orderId: o.id }, 'afterTransition side effects failed');
  }
}

/** If this order is the second drop of a batch whose first drop is still open, return that first drop. */
export async function batchFirstDrop(o: OrderRow): Promise<{ batch_first_drop: { lat: number; lng: number } | null }> {
  if (!o.batch_id || !o.rider_id || o.status === 'DELIVERED' || o.status === 'CANCELLED') return { batch_first_drop: null };
  const r = await pool.query(
    `SELECT drop_lat, drop_lng FROM orders WHERE batch_id = $1 AND id <> $2 AND rider_id = $3 AND status IN ('READY','PICKED_UP') AND assigned_at < $4 LIMIT 1`,
    [o.batch_id, o.id, o.rider_id, o.assigned_at ?? new Date()],
  );
  return { batch_first_drop: r.rowCount ? { lat: r.rows[0].drop_lat, lng: r.rows[0].drop_lng } : null };
}

async function refreshBatchPartner(o: OrderRow) {
  const r = await pool.query<OrderRow>(`SELECT * FROM orders WHERE batch_id = $1 AND id <> $2 AND status IN ('READY','PICKED_UP')`, [o.batch_id, o.id]);
  for (const partner of r.rows) await writeTrackSnapshot(partner, await batchFirstDrop(partner));
}

export async function liveEta(o: OrderRow) {
  const snap = (await readTrackSnapshot(o.id)) ?? (await writeTrackSnapshot(o, await batchFirstDrop(o)));
  const rider = o.rider_id ? await readRiderLoc(o.rider_id) : null;
  return smoothEta(o.id, computeEta(snap, rider));
}

// ---------------------------------------------------------------- reads

/** Who can see an order: owning customer/restaurant, the assigned or offered rider, admin. */
export function assertCanSee(o: OrderRow, p: Principal, opts: { forWrite?: boolean; offeredRider?: boolean } = {}) {
  if (p.role === 'admin') return;
  if (p.role === 'customer' && p.sub === o.customer_id) return;
  if (p.role === 'restaurant' && p.sub === o.restaurant_id) return;
  if (p.role === 'rider' && (p.sub === o.rider_id || opts.offeredRider)) return;
  if (opts.forWrite && p.role === 'rider') {
    // A rider acting on someone else's order: the state machine returns the precise 403.
    return;
  }
  if (config.hideForbiddenAs404) throw E.notFound('Order');
  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

export async function loadOrder(id: string): Promise<OrderRow> {
  const r = await pool.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [id]);
  if (!r.rowCount) throw E.notFound('Order');
  return r.rows[0]!;
}

export async function riderHasOfferFor(riderId: string, orderId: string): Promise<boolean> {
  const r = await pool.query(`SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status IN ('PENDING','ACCEPTED') LIMIT 1`, [orderId, riderId]);
  return (r.rowCount ?? 0) > 0;
}

export async function getOrderView(id: string, p: Principal) {
  const o = await loadOrder(id);
  const offered = p.role === 'rider' && p.sub !== o.rider_id ? await riderHasOfferFor(p.sub, id) : false;
  assertCanSee(o, p, { offeredRider: offered });
  const [timeline, delay, rider, eta] = await Promise.all([
    pool.query(`SELECT type, from_status, to_status, actor_role, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id`, [id]),
    pool.query(`SELECT is_late, late_by_seconds, primary_reason, reasons, suggested_action, computed_at FROM delay_classifications WHERE order_id = $1`, [id]),
    o.rider_id ? readRiderLoc(o.rider_id) : Promise.resolve(null),
    liveEta(o),
  ]);
  return toOrderJson(o, {
    rider: o.rider_id
      ? { id: o.rider_id, location: rider ? { lat: rider.lat, lng: rider.lng, heading: rider.heading, speed_kmh: rider.speed_kmh, updated_at: new Date(rider.ts).toISOString() } : null }
      : null,
    eta,
    timeline: timeline.rows.map((e) => ({ type: e.type, from: e.from_status, to: e.to_status, actor: e.actor_role, data: e.data, at: iso(e.created_at) })),
    delay: delay.rows[0] ?? null,
  });
}

export async function recordAssignmentMetric(o: { ready_at: Date | null }) {
  if (o.ready_at) readyToAssigned.observe((Date.now() - new Date(o.ready_at).getTime()) / 1000);
}
