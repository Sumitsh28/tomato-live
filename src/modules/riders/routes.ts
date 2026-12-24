import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth, principal, assertSelfOrAdmin, bearerSecurity } from '../../common/auth.ts';
import { assertUuid, E } from '../../common/errors.ts';
import { checkRate } from '../../common/ratelimit.ts';
import { errResponses, IdParam } from '../../common/schemas.ts';
import { ingestPing } from './location.ts';
import { acceptOffer, goOffline, listOffers, rejectOffer } from './offers.ts';

const OfferParams = Type.Object({ id: Type.String(), offerId: Type.String() });

export async function riderRoutes(app: FastifyInstance) {
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [auth(['rider', 'admin'])],
      schema: {
        tags: ['riders'],
        summary: 'Location ping (every ~5 s)',
        description:
          'Writes only to Redis (one atomic Lua call: GEOADD + last-seen + EWMA speed), then pushes location and ETA to the customers of orders this rider carries. Out-of-order pings (older `ts`) are ignored; GPS jumps over 150 km/h keep the previous position. `ts` may be unix seconds, unix ms or ISO; future times are clamped to now. Riders silent for 60 s go offline.',
        security: bearerSecurity,
        params: IdParam,
        body: Type.Object(
          {
            lat: Type.Number({ minimum: -90, maximum: 90 }),
            lng: Type.Number({ minimum: -180, maximum: 180 }),
            ts: Type.Optional(Type.Union([Type.Number(), Type.String()])),
            heading: Type.Optional(Type.Number()),
            speed: Type.Optional(Type.Number()),
            accuracy: Type.Optional(Type.Number()),
          },
          { additionalProperties: true },
        ),
        response: { 202: Type.Object({ accepted: Type.Boolean(), status: Type.String(), online: Type.Boolean(), ts: Type.String() }), ...errResponses(400, 401, 403, 429) },
      },
    },
    async (req, reply) => {
      const p = principal(req);
      const id = assertUuid((req.params as any).id, 'Rider');
      assertSelfOrAdmin(p, id);
      await checkRate('location', id, reply);
      const res = await ingestPing(id, req.body as any);
      return reply.code(202).send(res);
    },
  );

  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [auth(['rider', 'admin'])],
      schema: {
        tags: ['riders'],
        summary: 'Live (PENDING, unexpired) offers for this rider',
        security: bearerSecurity,
        params: IdParam,
        response: {
          200: Type.Object({ offers: Type.Array(Type.Object({ offer_id: Type.String(), order_id: Type.String() }, { additionalProperties: true })) }),
          ...errResponses(401, 403, 404),
        },
      },
    },
    async (req) => {
      const p = principal(req);
      const id = assertUuid((req.params as any).id, 'Rider');
      assertSelfOrAdmin(p, id);
      return listOffers(id);
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [auth(['rider'])],
      schema: {
        tags: ['riders'],
        summary: 'Accept an offer (first and only winner)',
        description:
          'Atomic: locks the order, claims rider capacity (CHECK active_orders <= capacity) and assigns with a compare-and-set on rider_id. Late accept (after 30 s, decided on the database clock) returns 409 OFFER_EXPIRED; at capacity returns 409 RIDER_AT_CAPACITY; retrying an accept that already succeeded returns 200 with the same assignment.',
        security: bearerSecurity,
        params: OfferParams,
        response: { 200: Type.Object({ offer_id: Type.String(), order_id: Type.String(), status: Type.String() }, { additionalProperties: true }), ...errResponses(401, 403, 404, 409, 429) },
      },
    },
    async (req, reply) => {
      const p = principal(req);
      const { id: rawId, offerId: rawOffer } = req.params as any;
      const id = assertUuid(rawId, 'Rider');
      assertSelfOrAdmin(p, id);
      const offerId = assertUuid(rawOffer, 'Offer');
      await checkRate('offer_action', id, reply);
      return acceptOffer(id, offerId);
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      preHandler: [auth(['rider'])],
      schema: { tags: ['riders'], summary: 'Reject an offer (re-dispatches immediately)', security: bearerSecurity, params: OfferParams },
    },
    async (req, reply) => {
      const p = principal(req);
      const { id: rawId, offerId: rawOffer } = req.params as any;
      const id = assertUuid(rawId, 'Rider');
      assertSelfOrAdmin(p, id);
      await checkRate('offer_action', id, reply);
      return rejectOffer(id, assertUuid(rawOffer, 'Offer'));
    },
  );

  app.post(
    '/api/riders/:id/shift',
    {
      preHandler: [auth(['rider', 'admin'])],
      schema: {
        tags: ['riders'],
        summary: 'Go offline on purpose (online again on next ping)',
        security: bearerSecurity,
        params: IdParam,
        body: Type.Object({ online: Type.Boolean() }),
      },
    },
    async (req) => {
      const p = principal(req);
      const id = assertUuid((req.params as any).id, 'Rider');
      assertSelfOrAdmin(p, id);
      const { online } = req.body as { online: boolean };
      if (online) return { online: true, note: 'Send a location ping to appear in dispatch' };
      return goOffline(id);
    },
  );

  app.get(
    '/api/riders/:id',
    { preHandler: [auth(['rider', 'admin'])], schema: { tags: ['riders'], summary: 'Rider profile and load', security: bearerSecurity, params: IdParam } },
    async (req) => {
      const p = principal(req);
      const id = assertUuid((req.params as any).id, 'Rider');
      assertSelfOrAdmin(p, id);
      const { pool } = await import('../../infra/db.ts');
      const r = await pool.query(`SELECT id, name, capacity, active_orders, status, last_seen_at FROM riders WHERE id = $1`, [id]);
      if (!r.rowCount) throw E.notFound('Rider');
      return r.rows[0];
    },
  );
}
