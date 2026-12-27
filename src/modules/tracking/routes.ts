import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ServerResponse } from 'node:http';
import { Type } from '@sinclair/typebox';
import { authenticateRequest, assertSelfOrAdmin, verifyToken, extractToken, bearerSecurity, type Principal } from '../../common/auth.ts';
import { assertUuid, AppError, E } from '../../common/errors.ts';
import { checkRate } from '../../common/ratelimit.ts';
import { config } from '../../config/index.ts';
import { K } from '../../infra/redis.ts';
import { sseGauge } from '../../infra/metrics.ts';
import { logger } from '../../infra/logger.ts';
import { getOrderView, loadOrder, assertCanSee, riderHasOfferFor } from '../orders/service.ts';
import { listOffers } from '../riders/offers.ts';
import { latestEventId, readEventsSince, streamIdGt, subscribe, type TrackEvent } from './events.ts';

const openPerUser = new Map<string, number>();
const allStreams = new Set<() => void>();

/** Close every stream (graceful shutdown): clients reconnect to another instance. */
export function closeAllStreams() {
  for (const close of [...allStreams]) close();
}

function claim(sub: string) {
  const n = openPerUser.get(sub) ?? 0;
  if (n >= config.sseMaxPerUser) throw new AppError(429, 'TOO_MANY_STREAMS', `At most ${config.sseMaxPerUser} open tracking streams per user`);
  openPerUser.set(sub, n + 1);
  return () => {
    const m = (openPerUser.get(sub) ?? 1) - 1;
    if (m <= 0) openPerUser.delete(sub);
    else openPerUser.set(sub, m);
  };
}

/** Writer with backpressure: while the socket is congested, location events are coalesced (latest wins). */
function sseWriter(raw: ServerResponse) {
  let congested = false;
  let pendingLocation: string | null = null;
  raw.on('drain', () => {
    congested = false;
    if (pendingLocation) {
      const p = pendingLocation;
      pendingLocation = null;
      congested = !raw.write(p);
    }
  });
  return (evt: { id?: string; type: string; data: unknown }) => {
    if (raw.writableEnded || raw.destroyed) return;
    const frame = `${evt.id ? `id: ${evt.id}\n` : ''}event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`;
    if (congested && evt.type === 'location') {
      pendingLocation = frame;
      return;
    }
    congested = !raw.write(frame);
  };
}

async function authForStream(req: FastifyRequest, orderId?: string): Promise<Principal> {
  const p = await authenticateRequest(req, true);
  const token = extractToken(req, true);
  if (token) {
    const claims = verifyToken(token);
    if (typeof claims.scope === 'string' && claims.scope.startsWith('track:') && claims.scope !== `track:${orderId}`) throw E.forbidden('This stream token is for another order');
  }
  return p;
}

export async function trackingRoutes(app: FastifyInstance) {
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['tracking'],
        summary: 'Live order tracking (Server-Sent Events)',
        description: [
          'Auth: `Authorization: Bearer <token>` or `?token=` (EventSource cannot send headers; prefer a 5-minute token from POST /api/orders/:id/track-token).',
          'Stream: `retry: 3000`, then `event: snapshot` (status, rider, location, ETA, timeline), then live events:',
          '`status`, `rider_assigned`, `location` (lat, lng, heading, speed_kmh, eta_seconds, eta_at, phase), `dispatch`, `delay`, `payment`, `rider_unassigned` and a final `end` on DELIVERED/CANCELLED.',
          'Each event has an `id`; reconnect with `Last-Event-ID` (or `?last_event_id=`) to replay missed events. A `: ping` comment is sent every 15 s.',
        ].join('\n\n'),
        security: bearerSecurity,
        params: Type.Object({ id: Type.String() }),
        querystring: Type.Object({ token: Type.Optional(Type.String()), last_event_id: Type.Optional(Type.String()) }),
        produces: ['text/event-stream'],
      },
    },
    async (req, reply) => {
      const orderId = assertUuid((req.params as any).id, 'Order');
      const p = await authForStream(req, orderId);
      await checkRate('track', p.sub, reply);
      const o = await loadOrder(orderId);
      const offered = p.role === 'rider' && p.sub !== o.rider_id ? await riderHasOfferFor(p.sub, orderId) : false;
      assertCanSee(o, p, { offeredRider: offered });
      const release = claim(p.sub);

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
        'X-Request-Id': String(req.id),
      });
      raw.flushHeaders?.();
      req.raw.socket.setNoDelay?.(true);
      req.raw.socket.setTimeout?.(0);
      raw.write(`retry: 3000\n\n`);
      const send = sseWriter(raw);
      sseGauge.inc();

      let lastSent = '0-0';
      let ready = false;
      const buffered: TrackEvent[] = [];
      let closed = false;
      let heartbeat: NodeJS.Timeout | null = null;
      let unsubscribe: (() => Promise<void>) | null = null;
      const close = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        allStreams.delete(close);
        void unsubscribe?.();
        release();
        sseGauge.dec();
        if (!raw.writableEnded) raw.end();
      };
      allStreams.add(close);
      req.raw.on('close', close);
      raw.on('error', close);

      const deliver = (e: TrackEvent) => {
        if (closed || !streamIdGt(e.id, lastSent)) return; // dedupe replay vs live
        lastSent = e.id;
        send(e);
        if (e.type === 'end') setTimeout(close, 250);
      };

      try {
        const resumeFrom = (req.headers['last-event-id'] as string | undefined) ?? (req.query as any).last_event_id;
        const validResume = typeof resumeFrom === 'string' && /^\d+-\d+$/.test(resumeFrom);
        const before = await latestEventId(orderId);
        // Subscribe first, buffer, then snapshot + replay, then flush: no gap, no duplicates.
        unsubscribe = await subscribe(K.orderChannel(orderId), (e) => (ready ? deliver(e) : buffered.push(e)));

        if (validResume) {
          lastSent = resumeFrom!;
          for (const e of await readEventsSince(orderId, resumeFrom!)) deliver(e);
        } else {
          const snapshot = await getOrderView(orderId, p);
          send({ id: before === '0-0' ? undefined : before, type: 'snapshot', data: snapshot });
          lastSent = before;
          for (const e of await readEventsSince(orderId, before)) deliver(e);
          if (snapshot.status === 'DELIVERED' || snapshot.status === 'CANCELLED') {
            send({ type: 'end', data: { order_id: orderId, status: snapshot.status } });
            setTimeout(close, 250);
          }
        }
        ready = true;
        for (const e of buffered.splice(0)) deliver(e);
        heartbeat = setInterval(() => {
          if (!raw.writableEnded) raw.write(`: ping ${Date.now()}\n\n`);
        }, config.sseHeartbeatMs);
      } catch (err) {
        logger.warn({ err, orderId }, 'SSE setup failed');
        send({ type: 'error', data: { code: 'STREAM_ERROR', message: 'Tracking stream failed, reconnect' } });
        close();
      }
    },
  );

  app.get(
    '/api/riders/:id/offers/stream',
    {
      schema: {
        tags: ['riders'],
        summary: 'Push new offers to a rider (SSE). Events: snapshot, offer, offer_expired, order_unassigned',
        security: bearerSecurity,
        params: Type.Object({ id: Type.String() }),
        querystring: Type.Object({ token: Type.Optional(Type.String()) }),
        produces: ['text/event-stream'],
      },
    },
    async (req, reply) => {
      const riderId = assertUuid((req.params as any).id, 'Rider');
      const p = await authenticateRequest(req, true);
      if (p.role !== 'rider' && p.role !== 'admin') throw E.forbidden();
      assertSelfOrAdmin(p, riderId);
      const release = claim(p.sub);
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': '*' });
      raw.write(`retry: 3000\n\n`);
      const send = sseWriter(raw);
      sseGauge.inc();
      const unsub = await subscribe(K.riderChannel(riderId), (e) => send(e));
      send({ type: 'snapshot', data: await listOffers(riderId) });
      const hb = setInterval(() => raw.write(`: ping\n\n`), config.sseHeartbeatMs);
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(hb);
        allStreams.delete(close);
        void unsub();
        release();
        sseGauge.dec();
        if (!raw.writableEnded) raw.end();
      };
      allStreams.add(close);
      req.raw.on('close', close);
    },
  );

  /**
   * WebSocket channel: GET /ws?token=<jwt>
   *   -> {"type":"subscribe","order_id":"..."}   receive the same events as SSE, as {"type": <event>, "id", ...data}
   *   -> {"type":"subscribe_offers","rider_id":"..."}
   *   -> {"type":"unsubscribe","order_id":"..."}
   *   -> {"type":"ping"}                          <- {"type":"pong"}
   */
  app.get('/ws', { websocket: true, schema: { tags: ['tracking'], summary: 'WebSocket tracking channel (see README for the protocol)', hide: false } as any }, async (socket: any, req: FastifyRequest) => {
    // Attach the listener synchronously: messages a client sends right after
    // connecting would otherwise be dropped while the token is being checked.
    const early: Buffer[] = [];
    let onMessage: ((buf: Buffer) => Promise<void>) | null = null;
    socket.on('message', (buf: Buffer) => (onMessage ? void onMessage(buf) : early.push(buf)));
    let p: Principal;
    try {
      p = await authenticateRequest(req, true);
    } catch {
      socket.send(JSON.stringify({ type: 'error', code: 'UNAUTHENTICATED' }));
      socket.close(4401, 'unauthenticated');
      return;
    }
    let release: () => void;
    try {
      release = claim(p.sub);
    } catch {
      socket.close(4429, 'too many streams');
      return;
    }
    sseGauge.inc();
    const subs = new Map<string, () => Promise<void>>();
    const sendJson = (x: unknown) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(x));
    };
    onMessage = async (buf: Buffer) => {
      let msg: any;
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return sendJson({ type: 'error', code: 'MALFORMED_JSON' });
      }
      try {
        if (msg.type === 'ping') return sendJson({ type: 'pong', at: Date.now() });
        if (msg.type === 'subscribe') {
          const orderId = assertUuid(msg.order_id, 'Order');
          if (subs.has(orderId)) return;
          const o = await loadOrder(orderId);
          assertCanSee(o, p, { offeredRider: p.role === 'rider' ? await riderHasOfferFor(p.sub, orderId) : false });
          const unsub = await subscribe(K.orderChannel(orderId), (e) => sendJson({ type: e.type, id: e.id, ...e.data }));
          subs.set(orderId, unsub);
          return sendJson({ type: 'snapshot', ...(await getOrderView(orderId, p)) });
        }
        if (msg.type === 'subscribe_offers') {
          const riderId = assertUuid(msg.rider_id, 'Rider');
          if (p.role !== 'admin' && p.sub !== riderId) throw E.forbidden();
          const key = `rider:${riderId}`;
          if (subs.has(key)) return;
          subs.set(key, await subscribe(K.riderChannel(riderId), (e) => sendJson({ type: e.type, ...e.data })));
          return sendJson({ type: 'offers_snapshot', ...(await listOffers(riderId)) });
        }
        if (msg.type === 'unsubscribe') {
          const k = msg.order_id ?? (msg.rider_id ? `rider:${msg.rider_id}` : '');
          await subs.get(k)?.();
          subs.delete(k);
          return sendJson({ type: 'unsubscribed', key: k });
        }
        sendJson({ type: 'error', code: 'UNKNOWN_MESSAGE' });
      } catch (err: any) {
        sendJson({ type: 'error', code: err?.code ?? 'ERROR', message: err?.message });
      }
    };
    for (const buf of early.splice(0)) await onMessage(buf);
    const hb = setInterval(() => socket.readyState === 1 && socket.ping?.(), config.sseHeartbeatMs);
    const close = () => {
      clearInterval(hb);
      for (const u of subs.values()) void u();
      subs.clear();
      allStreams.delete(close);
      release();
      sseGauge.dec();
      try {
        socket.close(1001, 'server shutting down');
      } catch {
        /* closed */
      }
    };
    allStreams.add(close);
    socket.on('close', () => {
      clearInterval(hb);
      for (const u of subs.values()) void u();
      subs.clear();
      if (allStreams.delete(close)) {
        release();
        sseGauge.dec();
      }
    });
  });
}
