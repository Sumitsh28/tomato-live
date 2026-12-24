import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth, principal, bearerSecurity } from '../../common/auth.ts';
import { assertUuid, E, isUuid } from '../../common/errors.ts';
import { checkRate } from '../../common/ratelimit.ts';
import { errResponses } from '../../common/schemas.ts';
import { pool } from '../../infra/db.ts';
import { ask } from './agent.ts';
import { classifyDelay } from './delay.ts';

export async function supportRoutes(app: FastifyInstance) {
  app.post(
    '/api/support/ask',
    {
      preHandler: [auth('any')],
      schema: {
        tags: ['support'],
        summary: 'AI support: "where is my order?" / "why is it late?"',
        description:
          'Answers only from real order data via tool calls (OpenAI function calling when OPENAI_API_KEY is set, otherwise rule-based). The answer is checked against the database before it is returned; `status`, `eta` and `delay` are filled by the server, never by the model. Without `order_id`, uses the caller\'s single open order (or asks which one).',
        security: bearerSecurity,
        body: Type.Object({ question: Type.String({ minLength: 1, maxLength: 2000 }), order_id: Type.Optional(Type.String()) }, { additionalProperties: true }),
        response: { 200: Type.Object({ answer: Type.String(), intent: Type.String(), order_id: Type.Union([Type.String(), Type.Null()]), status: Type.Union([Type.String(), Type.Null()]) }, { additionalProperties: true }), ...errResponses(400, 401, 429) },
      },
    },
    async (req, reply) => {
      const p = principal(req);
      await checkRate('support', p.sub, reply);
      const b = req.body as { question: string; order_id?: string; orderId?: string };
      const oid = b.order_id ?? (b as any).orderId;
      if (oid !== undefined && !isUuid(oid)) return ask(p, b.question, '00000000-0000-0000-0000-000000000000');
      return ask(p, b.question, oid ?? null);
    },
  );

  app.post(
    '/api/support/classify-delay',
    {
      preHandler: [auth('any')],
      schema: { tags: ['support'], summary: 'Classify why an order is late (rules engine, for ops)', security: bearerSecurity, body: Type.Object({ order_id: Type.String() }) },
    },
    async (req) => {
      const p = principal(req);
      const id = assertUuid((req.body as any).order_id, 'Order');
      const o = await pool.query(`SELECT customer_id, restaurant_id, rider_id FROM orders WHERE id = $1`, [id]);
      if (!o.rowCount) throw E.notFound('Order');
      const row = o.rows[0];
      if (p.role !== 'admin' && p.sub !== row.customer_id && p.sub !== row.restaurant_id && p.sub !== row.rider_id) throw E.forbidden();
      return classifyDelay(id);
    },
  );
}
