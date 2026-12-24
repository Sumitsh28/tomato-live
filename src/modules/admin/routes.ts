import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth, principal, bearerSecurity } from '../../common/auth.ts';
import { assertUuid, E } from '../../common/errors.ts';
import { pool } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { enqueueDispatch } from '../../infra/queue.ts';
import { config } from '../../config/index.ts';
import { runInvariants } from './invariants.ts';
import { listSurge, computeSurge } from '../dispatch/surge.ts';
import { reassignOrder } from '../dispatch/loops.ts';
import { classifyOpenOrders } from '../support/delay.ts';
import { toOrderJson, type OrderRow } from '../orders/service.ts';

export async function adminRoutes(app: FastifyInstance) {
  const admin = { preHandler: [auth(['admin'])] };

  app.get('/api/admin/invariants', { ...admin, schema: { tags: ['admin'], summary: 'Safety invariants (all counts must be 0): double assignment, over-capacity, counter drift...', security: bearerSecurity } }, async () => runInvariants());

  app.get(
    '/api/admin/orders',
    { ...admin, schema: { tags: ['admin'], summary: 'Orders (filter by status, batched, late)', security: bearerSecurity, querystring: Type.Object({ status: Type.Optional(Type.String()), batched: Type.Optional(Type.Boolean()), open: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }) } },
    async (req) => {
      const q = req.query as { status?: string; batched?: boolean; open?: boolean; limit?: number };
      const where: string[] = [];
      const params: unknown[] = [];
      if (q.status) {
        params.push(q.status.toUpperCase());
        where.push(`status = $${params.length}::order_status`);
      }
      if (q.batched) where.push('batch_id IS NOT NULL');
      if (q.open) where.push(`status NOT IN ('DELIVERED','CANCELLED')`);
      params.push(q.limit ?? 200);
      const r = await pool.query<OrderRow>(`SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT $${params.length}`, params);
      return { orders: r.rows.map((o) => toOrderJson(o)) };
    },
  );

  app.get('/api/admin/riders', { ...admin, schema: { tags: ['admin'], summary: 'Riders with live position, load and status', security: bearerSecurity } }, async () => {
    const r = await pool.query(`SELECT id, name, capacity, active_orders, status, last_seen_at FROM riders ORDER BY created_at DESC LIMIT 2000`);
    const pipe = redis.pipeline();
    for (const x of r.rows) pipe.hmget(K.riderLoc(x.id), 'lat', 'lng', 'ts', 'speed');
    const locs = (await pipe.exec()) ?? [];
    return {
      riders: r.rows.map((x, i) => {
        const [lat, lng, ts, speed] = (locs[i]?.[1] as (string | null)[]) ?? [];
        return { ...x, location: lat ? { lat: Number(lat), lng: Number(lng), updated_at: new Date(Number(ts)).toISOString(), speed_kmh: Number(speed) } : null };
      }),
    };
  });

  app.get('/api/admin/surge', { ...admin, schema: { tags: ['admin'], summary: 'Demand/supply per zone with surge level', security: bearerSecurity } }, async () => ({ zones: config.featureSurge ? await listSurge() : [], enabled: config.featureSurge }));
  app.post('/api/admin/surge/recompute', { ...admin, schema: { tags: ['admin'], summary: 'Recompute surge now', security: bearerSecurity } }, async () => ({ zones: await computeSurge() }));

  app.get('/api/admin/delays', { ...admin, schema: { tags: ['admin'], summary: 'Late or at-risk orders with classified reasons and suggested action', security: bearerSecurity, querystring: Type.Object({ refresh: Type.Optional(Type.Boolean()) }) } }, async (req) => {
    if ((req.query as any).refresh) await classifyOpenOrders();
    const r = await pool.query(
      `SELECT d.*, o.status FROM delay_classifications d JOIN orders o ON o.id = d.order_id
        WHERE o.status NOT IN ('DELIVERED','CANCELLED') AND (d.is_late OR d.primary_reason IS NOT NULL)
        ORDER BY d.late_by_seconds DESC LIMIT 500`,
    );
    const summary: Record<string, number> = {};
    for (const row of r.rows) if (row.primary_reason) summary[row.primary_reason] = (summary[row.primary_reason] ?? 0) + 1;
    return { by_reason: summary, orders: r.rows };
  });

  app.post(
    '/api/admin/orders/:id/reassign',
    { ...admin, schema: { tags: ['admin'], summary: 'Take an order back from its rider (before pickup) and re-dispatch', security: bearerSecurity, params: Type.Object({ id: Type.String() }) } },
    async (req) => {
      const id = assertUuid((req.params as any).id, 'Order');
      const o = await pool.query(`SELECT rider_id, status FROM orders WHERE id = $1`, [id]);
      if (!o.rowCount) throw E.notFound('Order');
      if (o.rows[0].status !== 'READY' || !o.rows[0].rider_id) throw E.conflict('NOT_REASSIGNABLE', 'Only READY orders with a rider can be reassigned');
      const ok = await reassignOrder(id, o.rows[0].rider_id, (req.body as any)?.reason ?? 'admin', { role: 'admin', id: principal(req).sub });
      if (!ok) throw E.conflict('CONFLICT', 'The order changed concurrently');
      return { reassigned: true };
    },
  );

  app.post('/api/admin/orders/:id/dispatch', { ...admin, schema: { tags: ['admin'], summary: 'Kick dispatch for an order now', security: bearerSecurity, params: Type.Object({ id: Type.String() }) } }, async (req) => {
    const id = assertUuid((req.params as any).id, 'Order');
    await enqueueDispatch(id, { reason: 'admin' });
    return { enqueued: true };
  });

  app.get('/api/admin/stats', { ...admin, schema: { tags: ['admin'], summary: 'Live counters for the ops dashboard', security: bearerSecurity } }, async () => {
    const [orders, riders, online] = await Promise.all([
      pool.query(`SELECT status, count(*)::int AS n FROM orders GROUP BY status`),
      pool.query(`SELECT status, count(*)::int AS n, sum(active_orders)::int AS load FROM riders GROUP BY status`),
      redis.zcard(K.lastSeen),
    ]);
    return { orders: Object.fromEntries(orders.rows.map((r) => [r.status, r.n])), riders: riders.rows, riders_live_in_redis: online };
  });
}
