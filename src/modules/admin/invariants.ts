import { pool } from '../../infra/db.ts';
import { invariantViolations } from '../../infra/metrics.ts';

/**
 * The safety properties of the system, checked against the source of truth.
 * Every count must be zero. Run continuously by the worker (exported as the
 * tl_invariant_violations metric) and on demand via GET /api/admin/invariants.
 */
export const CHECKS: Record<string, { sql: string; description: string }> = {
  orders_with_multiple_accepted_offers: {
    description: 'An order accepted by more than one rider (double assignment)',
    sql: `SELECT order_id AS id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`,
  },
  orders_with_multiple_live_offers: {
    description: 'An order offered to two riders at once',
    sql: `SELECT order_id AS id FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1`,
  },
  riders_over_capacity: {
    description: 'A rider holding more open orders than their capacity',
    sql: `SELECT r.id FROM riders r JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY','PICKED_UP') GROUP BY r.id, r.capacity HAVING count(*) > r.capacity`,
  },
  rider_load_counter_drift: {
    description: 'riders.active_orders differs from the real count of open assigned orders',
    sql: `SELECT r.id FROM riders r LEFT JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')
           GROUP BY r.id, r.active_orders HAVING count(o.id) <> r.active_orders`,
  },
  assigned_rider_mismatch: {
    description: 'An open order whose rider has no ACCEPTED offer for it, or vice versa',
    sql: `SELECT o.id FROM orders o
           WHERE o.status IN ('READY','PICKED_UP') AND o.rider_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.rider_id = o.rider_id AND f.status = 'ACCEPTED')`,
  },
  picked_up_without_rider: {
    description: 'PICKED_UP or DELIVERED with no rider',
    sql: `SELECT id FROM orders WHERE status IN ('PICKED_UP','DELIVERED') AND rider_id IS NULL`,
  },
  accepted_without_payment: {
    description: 'An order past PLACED that was never paid',
    sql: `SELECT id FROM orders WHERE status IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') AND payment_status NOT IN ('PAID','REFUND_REQUIRED')`,
  },
  riders_with_multiple_live_offers: {
    description: 'A rider holding two pending offers',
    sql: `SELECT rider_id AS id FROM offers WHERE status = 'PENDING' GROUP BY rider_id HAVING count(*) > 1`,
  },
};

/** Not a safety violation, but a liveness signal: READY orders nobody is working on. */
const STUCK_SQL = `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL AND ready_at < now() - interval '60 seconds'
  AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
  AND (next_dispatch_at IS NULL OR next_dispatch_at < now() - interval '30 seconds')`;

export async function runInvariants() {
  const results: Record<string, { count: number; description: string; sample: string[] }> = {};
  let total = 0;
  for (const [name, c] of Object.entries(CHECKS)) {
    const r = await pool.query(c.sql);
    results[name] = { count: r.rowCount ?? 0, description: c.description, sample: r.rows.slice(0, 5).map((x) => x.id) };
    invariantViolations.set({ check: name }, r.rowCount ?? 0);
    total += r.rowCount ?? 0;
  }
  const stuck = await pool.query(STUCK_SQL);
  const stats = await pool.query(`SELECT status, count(*)::int AS n FROM orders GROUP BY status`);
  const offers = await pool.query(`SELECT status, count(*)::int AS n FROM offers GROUP BY status`);
  return {
    ok: total === 0,
    total_violations: total,
    checks: results,
    liveness: { stuck_ready_orders: stuck.rowCount ?? 0, sample: stuck.rows.slice(0, 5).map((x) => x.id) },
    orders_by_status: Object.fromEntries(stats.rows.map((x) => [x.status, x.n])),
    offers_by_status: Object.fromEntries(offers.rows.map((x) => [x.status, x.n])),
    checked_at: new Date().toISOString(),
  };
}
