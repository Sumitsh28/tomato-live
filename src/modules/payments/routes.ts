import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { config } from '../../config/index.ts';
import { withTx } from '../../infra/db.ts';
import { webhookCounter } from '../../infra/metrics.ts';
import { logger } from '../../infra/logger.ts';
import { AppError, E, errorBody, isUuid } from '../../common/errors.ts';
import { newId, sha256 } from '../../common/ids.ts';
import { checkRate } from '../../common/ratelimit.ts';
import { errResponses } from '../../common/schemas.ts';
import { verifySignature } from './verify.ts';
import { insertOrderEvent, transitionOrder } from '../orders/service.ts';
import { publishOrderEvent } from '../tracking/events.ts';

type Outcome = { http: number; body: Record<string, unknown>; orderId?: string; paid?: boolean };

export async function paymentRoutes(app: FastifyInstance) {
  // Encapsulated: inside this plugin the body is kept as raw bytes, because the
  // HMAC must be computed over exactly what the provider sent.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body));

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['payments'],
        summary: 'Payment provider webhook (signed)',
        description:
          'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Rejected: missing/malformed header (400), bad signature (401), timestamp older or newer than 300 s (401), an event id already processed (409 WEBHOOK_REPLAYED, no side effects). Body: `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`. Effects commit in the same transaction as the event-id record, so a crash never half-applies an event.',
        headers: Type.Object({ 'x-signature': Type.Optional(Type.String()) }),
        body: Type.Unknown({ description: 'Raw JSON body: {"id","type","data":{"order_id","amount"}}' }),
        response: { 200: Type.Object({ received: Type.Boolean(), event_id: Type.String(), outcome: Type.String(), order_id: Type.Optional(Type.String()), payment_status: Type.Optional(Type.String()) }, { additionalProperties: true }), ...errResponses(400, 401, 404, 409, 413) },
      },
    },
    async (req, rep) => {
      const reply = rep as any;
      await checkRate('webhook_ip', req.ip, reply);
      const raw = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.from(typeof req.body === 'string' ? req.body : '');

      // 1-4: signature BEFORE parsing or touching the database.
      const sig = verifySignature(req.headers['x-signature'], raw, config.webhookSecret, config.webhookToleranceSeconds);
      if (!sig.ok) {
        webhookCounter.inc({ outcome: sig.code.toLowerCase() });
        return reply.code(sig.status).send(errorBody(req, sig.code, sig.message));
      }

      // 5: parse + validate.
      let evt: any;
      try {
        evt = JSON.parse(raw.toString('utf8'));
      } catch {
        return reply.code(400).send(errorBody(req, 'MALFORMED_JSON', 'Body is not valid JSON'));
      }
      if (!evt || typeof evt !== 'object' || typeof evt.id !== 'string' || evt.id.length === 0 || evt.id.length > 255 || typeof evt.type !== 'string') {
        return reply.code(400).send(errorBody(req, 'VALIDATION_ERROR', 'Event must have string id and type'));
      }
      const orderId = evt.data?.order_id;
      const needsOrder = evt.type === 'payment.succeeded' || evt.type === 'payment.failed';
      if (needsOrder && !isUuid(orderId)) return reply.code(400).send(errorBody(req, 'VALIDATION_ERROR', 'data.order_id must be a valid order id'));
      const amount = evt.data?.amount === undefined || evt.data?.amount === null ? null : Number(evt.data.amount);
      if (evt.type === 'payment.succeeded' && (amount === null || !Number.isFinite(amount) || amount < 0)) {
        return reply.code(400).send(errorBody(req, 'VALIDATION_ERROR', 'data.amount must be a non-negative number'));
      }

      // 6: process exactly once.
      const bodyHash = sha256(raw);
      let out: Outcome;
      try {
        out = await withTx(async (tx) => {
          const first = await tx.query(
            `INSERT INTO webhook_events (event_id, body_sha256, signature_t, type, outcome) VALUES ($1,$2,$3,$4,'processing') ON CONFLICT DO NOTHING RETURNING event_id`,
            [evt.id, bodyHash, sig.t, evt.type],
          );
          if (!first.rowCount) {
            throw new AppError(config.webhookDuplicateStatus === 200 ? 200 : config.webhookDuplicateStatus, 'WEBHOOK_REPLAYED', 'This event was already processed', { event_id: evt.id });
          }

          let result: Outcome;
          if (evt.type === 'payment.succeeded' || evt.type === 'payment.failed') {
            const o = await tx.query(`SELECT id, status, payment_status, total FROM orders WHERE id = $1 FOR UPDATE`, [orderId.toLowerCase()]);
            if (!o.rowCount) throw E.notFound('Order');
            const order = o.rows[0];
            let paymentStatus = 'recorded';
            let newOrderPayment: string | null = null;
            let refund = false;

            if (evt.type === 'payment.succeeded') {
              if (order.payment_status === 'PAID') {
                paymentStatus = 'duplicate_charge';
                refund = true;
              } else if (Math.abs(Number(order.total) - (amount as number)) > config.paymentAmountTolerance) {
                paymentStatus = 'amount_mismatch';
                newOrderPayment = 'AMOUNT_MISMATCH';
              } else if (order.status === 'CANCELLED') {
                paymentStatus = 'paid_after_cancel';
                newOrderPayment = 'PAID';
                refund = true;
              } else {
                paymentStatus = 'succeeded';
                newOrderPayment = 'PAID';
              }
            } else {
              paymentStatus = 'failed';
              if (order.payment_status !== 'PAID') newOrderPayment = 'FAILED';
            }

            if (newOrderPayment || refund) {
              await tx.query(
                `UPDATE orders SET payment_status = COALESCE($2::payment_status, payment_status), refund_required = refund_required OR $3, updated_at = now(), version = version + 1 WHERE id = $1`,
                [order.id, newOrderPayment, refund],
              );
            }
            await tx.query(`INSERT INTO payments (id, order_id, provider_event_id, type, amount, status, raw) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
              newId(),
              order.id,
              evt.id,
              evt.type,
              amount,
              paymentStatus,
              evt,
            ]);
            await insertOrderEvent(tx, order.id, `payment.${paymentStatus}`, null, null, { role: 'provider', id: evt.id }, { amount, event_id: evt.id });
            const finalPayment = newOrderPayment ?? order.payment_status;
            result = {
              http: 200,
              orderId: order.id,
              paid: paymentStatus === 'succeeded',
              body: { received: true, event_id: evt.id, outcome: paymentStatus, order_id: order.id, payment_status: finalPayment, refund_required: refund || undefined },
            };
          } else {
            result = { http: 200, body: { received: true, event_id: evt.id, outcome: 'ignored_unknown_type' } };
          }
          await tx.query(`UPDATE webhook_events SET outcome = $2 WHERE event_id = $1`, [evt.id, String(result.body.outcome)]);
          return result;
        });
      } catch (err) {
        if (err instanceof AppError && err.code === 'WEBHOOK_REPLAYED') {
          webhookCounter.inc({ outcome: 'replayed' });
          if (err.status === 200) return reply.code(200).send({ received: true, event_id: evt.id, outcome: 'duplicate', duplicate: true });
        }
        throw err;
      }

      webhookCounter.inc({ outcome: String(out.body.outcome) });
      if (out.orderId) {
        void publishOrderEvent(out.orderId, 'payment', { payment_status: out.body.payment_status, outcome: out.body.outcome });
        if (out.paid && config.autoAcceptOnPayment) {
          transitionOrder(out.orderId, 'ACCEPTED', null, { system: true, reason: 'auto-accepted on payment' }).catch((err) =>
            logger.warn({ err, orderId: out.orderId }, 'auto-accept after payment failed'),
          );
        }
      }
      return reply.code(out.http).send(out.body);
    },
  );
}
