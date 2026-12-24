import { pool } from '../../infra/db.ts';
import { enqueueDispatch } from '../../infra/queue.ts';
import type { LatLng } from '../../common/geo.ts';

/**
 * Capacity appeared near `p` (a rider came online or delivered): dispatch the
 * oldest READY orders that have no rider and no live offer, nearest first
 * within ~10 km. Duplicate enqueues are harmless.
 */
export async function kickWaitingOrdersNear(p: LatLng, reason: string, limit = 4) {
  const dLat = 0.09; // ~10 km
  const dLng = 0.09 / Math.max(0.2, Math.cos((p.lat * Math.PI) / 180));
  const r = await pool.query(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND o.pickup_lat BETWEEN $1 AND $2 AND o.pickup_lng BETWEEN $3 AND $4
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.ready_at ASC
      LIMIT $5`,
    [p.lat - dLat, p.lat + dLat, p.lng - dLng, p.lng + dLng, limit],
  );
  await Promise.all(r.rows.map((row) => enqueueDispatch(row.id, { reason })));
  return r.rowCount ?? 0;
}
