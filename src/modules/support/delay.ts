import { pool } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { haversine } from '../../common/geo.ts';
import { surgeFactorAt } from '../dispatch/surge.ts';
import { publishOrderEvent } from '../tracking/events.ts';
import { computeEta, readRiderLoc, readTrackSnapshot } from '../tracking/eta.ts';

export const REASONS = {
  PAYMENT_PENDING: 'Waiting for payment to go through',
  RESTAURANT_SLOW_ACCEPT: 'The restaurant took long to accept the order',
  PREP_DELAY: 'The kitchen is taking longer than usual to prepare the food',
  NO_RIDERS_NEARBY: 'No delivery partner was free nearby',
  OFFERS_DECLINED: 'Several delivery partners missed or declined the order',
  HIGH_DEMAND_SURGE: 'Very high demand in the area right now',
  RIDER_FAR_AT_ASSIGNMENT: 'The assigned delivery partner started far from the restaurant',
  RIDER_STALLED: 'The delivery partner has not moved for a few minutes',
  RIDER_SIGNAL_LOST: 'We lost the delivery partner’s location signal',
  BATCHED_SECOND_DROP: 'The delivery partner is completing another drop on the way',
  LONG_DISTANCE: 'The delivery address is far from the restaurant',
} as const;
export type ReasonCode = keyof typeof REASONS;

const ACTIONS: Partial<Record<ReasonCode, string>> = {
  PAYMENT_PENDING: 'Check payment provider status',
  RESTAURANT_SLOW_ACCEPT: 'Call the restaurant',
  PREP_DELAY: 'Call the restaurant for a prep update',
  NO_RIDERS_NEARBY: 'Widen dispatch radius or move idle riders toward the zone',
  OFFERS_DECLINED: 'Raise rider incentive for this order',
  HIGH_DEMAND_SURGE: 'Activate surge incentives; extend promised times for new orders',
  RIDER_FAR_AT_ASSIGNMENT: 'Review dispatch radius settings',
  RIDER_STALLED: 'Call the rider',
  RIDER_SIGNAL_LOST: 'Call the rider; reassign if not picked up',
  BATCHED_SECOND_DROP: 'None, expected',
  LONG_DISTANCE: 'None, expected',
};

export type DelayResult = {
  order_id: string;
  status: string;
  is_late: boolean;
  late_by_seconds: number;
  primary_reason: ReasonCode | null;
  reasons: { code: ReasonCode; description: string; minutes_lost: number }[];
  evidence: Record<string, unknown>;
  suggested_action: string | null;
};

const mins = (ms: number) => Math.round((ms / 60000) * 10) / 10;

/**
 * Rules over real timestamps and live signals (no LLM): testable, explainable,
 * and it can never invent a reason. The support agent reads this result.
 */
export async function classifyDelay(orderId: string, persist = true): Promise<DelayResult | null> {
  const r = await pool.query(
    `SELECT o.*, rs.avg_prep_seconds,
            (SELECT count(*) FROM offers f WHERE f.order_id = o.id AND f.status IN ('EXPIRED','REJECTED'))::int AS missed_offers,
            (SELECT f.distance_m FROM offers f WHERE f.order_id = o.id AND f.status = 'ACCEPTED' ORDER BY created_at DESC LIMIT 1) AS assign_distance_m
       FROM orders o JOIN restaurants rs ON rs.id = o.restaurant_id WHERE o.id = $1`,
    [orderId],
  );
  const o = r.rows[0];
  if (!o) return null;
  const now = Date.now();
  const t = (d: Date | null) => (d ? new Date(d).getTime() : null);
  const created = t(o.created_at)!;
  const accepted = t(o.accepted_at);
  const ready = t(o.ready_at);
  const assigned = t(o.assigned_at);
  const picked = t(o.picked_up_at);
  const delivered = t(o.delivered_at);
  const end = delivered ?? now;

  const reasons: DelayResult['reasons'] = [];
  const add = (code: ReasonCode, msLost: number) => reasons.push({ code, description: REASONS[code], minutes_lost: Math.max(0, mins(msLost)) });

  if (o.payment_status !== 'PAID' && o.status === 'PLACED' && now - created > 5 * 60_000) add('PAYMENT_PENDING', now - created - 5 * 60_000);
  if (o.payment_status === 'PAID' && (accepted ?? (o.status === 'PLACED' ? now : null)) !== null) {
    const acc = accepted ?? now;
    if (acc - created > 5 * 60_000) add('RESTAURANT_SLOW_ACCEPT', acc - created - 3 * 60_000);
  }
  if (accepted) {
    const prepEnd = ready ?? (o.status === 'ACCEPTED' ? now : null);
    const expected = o.avg_prep_seconds * 1000;
    if (prepEnd && prepEnd - accepted > expected * 1.5) add('PREP_DELAY', prepEnd - accepted - expected);
  }
  if (ready) {
    const assignEnd = assigned ?? (o.status === 'READY' && !o.rider_id ? now : null);
    if (assignEnd && assignEnd - ready > 2 * 60_000) {
      if (o.missed_offers >= 3) add('OFFERS_DECLINED', assignEnd - ready - 60_000);
      else add('NO_RIDERS_NEARBY', assignEnd - ready - 60_000);
    }
    const surge = await surgeFactorAt({ lat: o.pickup_lat, lng: o.pickup_lng });
    if (surge >= 1.5 && assignEnd && assignEnd - ready > 60_000) add('HIGH_DEMAND_SURGE', 60_000);
  }
  if (o.assign_distance_m && o.assign_distance_m > 4000) add('RIDER_FAR_AT_ASSIGNMENT', ((o.assign_distance_m - 2000) * 1.35) / (20 / 3.6));
  if (o.rider_id && !delivered && o.status !== 'CANCELLED') {
    const loc = await readRiderLoc(o.rider_id);
    if (!loc || loc.age_s > 60) add('RIDER_SIGNAL_LOST', loc ? loc.age_s * 1000 : 60_000);
    else if (picked && o.status === 'PICKED_UP') {
      const hist = await pool.query(`SELECT lat, lng FROM rider_location_history WHERE rider_id = $1 AND ts > now() - interval '4 minutes' ORDER BY ts LIMIT 1`, [o.rider_id]);
      if (hist.rowCount && now - picked > 4 * 60_000 && haversine(hist.rows[0], loc) < 50) add('RIDER_STALLED', 4 * 60_000);
    }
  }
  if (o.batch_id) add('BATCHED_SECOND_DROP', 3 * 60_000);
  const distM = haversine({ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.drop_lat, lng: o.drop_lng });
  if (distM > 8000) add('LONG_DISTANCE', 0);

  // Late = (delivered time or current ETA) past the promise.
  const promised = t(o.promised_at);
  let expectedArrival = end;
  if (!delivered && o.status !== 'CANCELLED') {
    const snap = await readTrackSnapshot(orderId);
    if (snap) {
      const loc = o.rider_id ? await readRiderLoc(o.rider_id) : null;
      expectedArrival = now + computeEta(snap, loc).eta_seconds * 1000;
    }
  }
  const lateBy = promised ? Math.max(0, Math.round((expectedArrival - promised) / 1000)) : 0;
  reasons.sort((a, b) => b.minutes_lost - a.minutes_lost);
  const primary = reasons[0]?.code ?? null;
  const result: DelayResult = {
    order_id: orderId,
    status: o.status,
    is_late: lateBy > 0,
    late_by_seconds: lateBy,
    primary_reason: lateBy > 0 || reasons.length ? primary : null,
    reasons,
    evidence: {
      created_at: o.created_at,
      accepted_at: o.accepted_at,
      ready_at: o.ready_at,
      assigned_at: o.assigned_at,
      picked_up_at: o.picked_up_at,
      delivered_at: o.delivered_at,
      promised_at: o.promised_at,
      missed_offers: o.missed_offers,
      restaurant_avg_prep_minutes: Math.round(o.avg_prep_seconds / 60),
      distance_km: Math.round(distM / 100) / 10,
    },
    suggested_action: primary ? (ACTIONS[primary] ?? null) : null,
  };
  if (persist) {
    await pool.query(
      `INSERT INTO delay_classifications (order_id, is_late, late_by_seconds, primary_reason, reasons, evidence, suggested_action, computed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now())
       ON CONFLICT (order_id) DO UPDATE SET is_late = EXCLUDED.is_late, late_by_seconds = EXCLUDED.late_by_seconds, primary_reason = EXCLUDED.primary_reason,
         reasons = EXCLUDED.reasons, evidence = EXCLUDED.evidence, suggested_action = EXCLUDED.suggested_action, computed_at = now()`,
      [orderId, result.is_late, result.late_by_seconds, result.primary_reason, JSON.stringify(result.reasons), result.evidence, result.suggested_action],
    );
    // Tell the customer (and ops) once when an order becomes late or the reason changes.
    const sigKey = `${K.orderEta(orderId)}:delaysig`;
    const sig = `${result.is_late}|${result.primary_reason}`;
    const prev = await redis.getset(sigKey, sig);
    await redis.expire(sigKey, 6 * 3600);
    if (prev !== sig && result.is_late) void publishOrderEvent(orderId, 'delay', { is_late: true, late_by_seconds: lateBy, primary_reason: primary, description: primary ? REASONS[primary] : null });
  }
  return result;
}

/** Worker loop: classify every open order that has a promise (cheap; tens of rows). */
export async function classifyOpenOrders(limit = 500): Promise<number> {
  const r = await pool.query(`SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT $1`, [limit]);
  for (const row of r.rows) await classifyDelay(row.id).catch(() => null);
  return r.rowCount ?? 0;
}
