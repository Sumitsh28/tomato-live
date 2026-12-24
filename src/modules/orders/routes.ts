import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth, principal, bearerSecurity, signToken } from '../../common/auth.ts';
import { assertUuid, E } from '../../common/errors.ts';
import { checkRate } from '../../common/ratelimit.ts';
import { errResponses, IdParam } from '../../common/schemas.ts';
import { pool } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { createOrder, getOrderView, loadOrder, assertCanSee, toOrderJson, transitionOrder, type OrderRow } from './service.ts';
import { normalizeStatus } from './stateMachine.ts';

export async function orderRoutes(app: FastifyInstance) {
  app.post(
    '/api/orders',
    {
      preHandler: [auth(['customer'])],
      schema: {
        tags: ['orders'],
        summary: 'Place an order (idempotent)',
        description:
          'Requires an `Idempotency-Key` header. Retrying with the same key and body returns the same order (header `Idempotent-Replayed: true`); the same key with a different body returns 422. Accepts `restaurant_id`, `items[{name, price, qty}]`, and a delivery location as `delivery: {lat, lng}` (aliases: dropoff, delivery_location, address, or top-level lat/lng; defaults to the customer location).',
        security: bearerSecurity,
        headers: Type.Object({ 'idempotency-key': Type.Optional(Type.String({ description: 'Unique per logical order, max 255 chars' })) }),
        body: Type.Object(
          {
            restaurant_id: Type.Optional(Type.String({ format: 'uuid' })),
            items: Type.Optional(Type.Array(Type.Object({ name: Type.Optional(Type.String()), price: Type.Optional(Type.Number()), qty: Type.Optional(Type.Integer()) }, { additionalProperties: true }))),
            delivery: Type.Optional(Type.Object({ lat: Type.Number(), lng: Type.Number() })),
          },
          { additionalProperties: true },
        ),
        response: { 201: { $ref: 'Order#' }, ...errResponses(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    async (req, reply) => {
      const p = principal(req);
      await checkRate('order_create', p.sub, reply);
      const { order, replayed } = await createOrder(p, req.headers['idempotency-key'] as string | undefined, req.body);
      if (replayed) reply.header('Idempotent-Replayed', 'true');
      return reply.code(201).send(order);
    },
  );

  app.get(
    '/api/orders',
    {
      preHandler: [auth('any')],
      schema: {
        tags: ['orders'],
        summary: 'List my orders (customer, restaurant, rider) or all orders (admin)',
        security: bearerSecurity,
        querystring: Type.Object({ status: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }),
      },
    },
    async (req) => {
      const p = principal(req);
      const q = req.query as { status?: string; limit?: number };
      const limit = q.limit ?? 50;
      const status = q.status ? normalizeStatus(q.status) : null;
      const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[p.role];
      const where: string[] = [];
      const params: unknown[] = [];
      if (col) {
        params.push(p.sub);
        where.push(`${col} = $${params.length}`);
      }
      if (status) {
        params.push(status);
        where.push(`status = $${params.length}`);
      }
      params.push(limit);
      const r = await pool.query<OrderRow>(`SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT $${params.length}`, params);
      return { orders: r.rows.map((o) => toOrderJson(o)) };
    },
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: [auth('any')],
      schema: {
        tags: ['orders'],
        summary: 'Get an order with rider location, live ETA, timeline and delay analysis',
        security: bearerSecurity,
        params: IdParam,
        response: { 200: { $ref: 'Order#' }, ...errResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const id = assertUuid((req.params as any).id, 'Order');
      return getOrderView(id, principal(req));
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [auth('any')],
      schema: {
        tags: ['orders'],
        summary: 'Move an order through its state machine',
        description:
          'Legal edges: PLACED→ACCEPTED (restaurant, only after payment) → READY (restaurant; starts dispatch) → PICKED_UP (assigned rider) → DELIVERED (assigned rider). CANCELLED: customer while PLACED (or within the cancel window after acceptance), restaurant before pickup, admin any time before delivery. Illegal edges return 409 ILLEGAL_TRANSITION with the allowed next states. Status is case-insensitive. Optional `Idempotency-Key` makes retries return the first response.',
        security: bearerSecurity,
        params: IdParam,
        body: Type.Object({ status: Type.Optional(Type.String({ examples: ['ACCEPTED'] })), to: Type.Optional(Type.String()), reason: Type.Optional(Type.String({ maxLength: 300 })) }, { additionalProperties: true }),
        response: { 200: { $ref: 'Order#' }, ...errResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const p = principal(req);
      const id = assertUuid((req.params as any).id, 'Order');
      const body = (req.body ?? {}) as { status?: string; to?: string; reason?: string };
      if (body.status === undefined && body.to === undefined) throw E.validation('status is required', { field: 'status' });
      const to = normalizeStatus(body.status ?? body.to);

      const idem = req.headers['idempotency-key'];
      const idemRedisKey = typeof idem === 'string' && idem ? `${K.orderTrack(id)}:status-idem:${p.sub}:${idem.slice(0, 200)}` : null;
      if (idemRedisKey) {
        const prev = await redis.get(idemRedisKey);
        if (prev) {
          reply.header('Idempotent-Replayed', 'true');
          return JSON.parse(prev);
        }
      }
      const res = await transitionOrder(id, to, p, { reason: body.reason });
      const out = toOrderJson(res.order, res.noop ? { noop: true } : {});
      if (idemRedisKey) await redis.set(idemRedisKey, JSON.stringify(out), 'EX', 24 * 3600);
      return out;
    },
  );

  app.post(
    '/api/orders/:id/track-token',
    {
      preHandler: [auth('any')],
      schema: {
        tags: ['tracking'],
        summary: 'Mint a 5-minute token for EventSource (which cannot send headers)',
        description: 'Use as `GET /api/orders/:id/track?token=...` so long-lived tokens never appear in URLs.',
        security: bearerSecurity,
        params: IdParam,
      },
    },
    async (req) => {
      const p = principal(req);
      const id = assertUuid((req.params as any).id, 'Order');
      const o = await loadOrder(id);
      assertCanSee(o, p);
      const token = signToken({ sub: p.sub, role: p.role, uid: p.uid, tv: p.tv }, 300, { scope: `track:${id}` });
      return { token, expires_in: 300, url: `/api/orders/${id}/track?token=${token}` };
    },
  );
}
