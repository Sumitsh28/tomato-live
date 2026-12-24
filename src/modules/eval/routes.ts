import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { config } from '../../config/index.ts';
import { withTx } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { signToken } from '../../common/auth.ts';
import { E } from '../../common/errors.ts';
import { newId } from '../../common/ids.ts';
import { isValidLatLng, jitter } from '../../common/geo.ts';

const MAX_PER_KIND = 2000;

/**
 * Test hook used by the automated evaluator. Exists only when
 * ENABLE_EVAL_HOOKS=true; otherwise the route is not even registered (404).
 */
export async function evalRoutes(app: FastifyInstance) {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Create test actors near a point (enabled by ENABLE_EVAL_HOOKS=true)',
        description:
          'Creates riders, restaurants and customers within EVAL_SPREAD_METERS (default 1 km) of `near`. Riders start ONLINE at their position (they go offline after 60 s without a ping, like everyone else). Tokens are JWTs for `Authorization: Bearer <token>`.',
        body: Type.Object({
          riders: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_PER_KIND })),
          restaurants: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_PER_KIND })),
          customers: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_PER_KIND })),
          near: Type.Optional(Type.Object({ lat: Type.Number(), lng: Type.Number() })),
          rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        }),
        response: {
          200: Type.Object({
            riders: Type.Array(Type.Object({ id: Type.String(), token: Type.String(), capacity: Type.Integer() }, { additionalProperties: true })),
            restaurants: Type.Array(Type.Object({ id: Type.String(), token: Type.String() }, { additionalProperties: true })),
            customers: Type.Array(Type.Object({ id: Type.String(), token: Type.String() }, { additionalProperties: true })),
          }),
        },
      },
    },
    async (req) => {
      const b = req.body as { riders?: number; restaurants?: number; customers?: number; near?: { lat: number; lng: number }; rider_capacity?: number };
      const near = b.near ?? { lat: 12.9716, lng: 77.5946 };
      if (!isValidLatLng(near.lat, near.lng)) throw E.validation('near must have a valid lat and lng', { field: 'near' });
      const cap = b.rider_capacity ?? 2;
      const spread = config.evalSpreadMeters;
      const mk = (n = 0) => Array.from({ length: n }, () => ({ uid: newId(), id: newId(), pos: jitter(near, spread) }));
      const riders = mk(b.riders);
      const restaurants = mk(b.restaurants);
      const customers = mk(b.customers);
      const all = [...riders.map((x) => ({ ...x, role: 'rider' })), ...restaurants.map((x) => ({ ...x, role: 'restaurant' })), ...customers.map((x) => ({ ...x, role: 'customer' }))];

      await withTx(async (tx) => {
        if (all.length) {
          await tx.query(`INSERT INTO users (id, role, name) SELECT * FROM unnest($1::uuid[], $2::user_role[], $3::text[])`, [all.map((a) => a.uid), all.map((a) => a.role), all.map((a) => `eval-${a.role}`)]);
        }
        if (riders.length) {
          await tx.query(
            `INSERT INTO riders (id, user_id, name, capacity, status, last_seen_at, last_lat, last_lng)
             SELECT r.id, r.uid, 'eval-rider', $3, $4::rider_status, CASE WHEN $4 = 'ONLINE' THEN now() END, r.lat, r.lng
             FROM unnest($1::uuid[], $2::uuid[], $5::float8[], $6::float8[]) AS r(id, uid, lat, lng)`,
            [riders.map((r) => r.id), riders.map((r) => r.uid), cap, config.evalSeedOnline ? 'ONLINE' : 'OFFLINE', riders.map((r) => r.pos.lat), riders.map((r) => r.pos.lng)],
          );
        }
        if (restaurants.length) {
          await tx.query(
            `INSERT INTO restaurants (id, user_id, name, lat, lng, avg_prep_seconds) SELECT r.id, r.uid, 'Eval Kitchen', r.lat, r.lng, 600 FROM unnest($1::uuid[], $2::uuid[], $3::float8[], $4::float8[]) AS r(id, uid, lat, lng)`,
            [restaurants.map((r) => r.id), restaurants.map((r) => r.uid), restaurants.map((r) => r.pos.lat), restaurants.map((r) => r.pos.lng)],
          );
        }
        if (customers.length) {
          await tx.query(
            `INSERT INTO customers (id, user_id, name, default_lat, default_lng) SELECT r.id, r.uid, 'eval-customer', r.lat, r.lng FROM unnest($1::uuid[], $2::uuid[], $3::float8[], $4::float8[]) AS r(id, uid, lat, lng)`,
            [customers.map((r) => r.id), customers.map((r) => r.uid), customers.map((r) => r.pos.lat), customers.map((r) => r.pos.lng)],
          );
        }
      });

      if (config.evalSeedOnline && riders.length) {
        const now = Date.now();
        const pipe = redis.pipeline();
        for (const r of riders) {
          pipe.geoadd(K.geoOnline, r.pos.lng, r.pos.lat, r.id);
          pipe.zadd(K.lastSeen, now, r.id);
          pipe.hset(K.riderLoc(r.id), { lat: r.pos.lat, lng: r.pos.lng, ts: now, speed: 0 });
        }
        await pipe.exec();
      }

      const tok = (x: { id: string; uid: string }, role: 'rider' | 'restaurant' | 'customer') => signToken({ sub: x.id, role, uid: x.uid });
      return {
        riders: riders.map((r) => ({ id: r.id, token: tok(r, 'rider'), capacity: cap, location: r.pos })),
        restaurants: restaurants.map((r) => ({ id: r.id, token: tok(r, 'restaurant'), location: r.pos })),
        customers: customers.map((r) => ({ id: r.id, token: tok(r, 'customer'), location: r.pos })),
      };
    },
  );
}
