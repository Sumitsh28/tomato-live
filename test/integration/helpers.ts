import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { pool } from '../../src/infra/db.ts';
import { redis, redisSub } from '../../src/infra/redis.ts';
import { closeQueues } from '../../src/infra/queue.ts';
import { signPayload } from '../../src/modules/payments/verify.ts';
import { seedAdmin } from '../../src/modules/auth/routes.ts';

export let app: FastifyInstance;

export async function setupApp() {
  app = await buildApp();
  await app.ready();
  await seedAdmin();
  return app;
}

export async function teardown() {
  await app?.close();
  await closeQueues();
  await pool.end();
  redis.disconnect();
  redisSub.disconnect();
}

export type Actor = { id: string; token: string; capacity?: number; location: { lat: number; lng: number } };

let spot = 0;
/** Each call gets its own neighbourhood so tests don't see each other's riders. */
export async function actors(n: { riders?: number; restaurants?: number; customers?: number; capacity?: number }) {
  spot++;
  const near = { lat: 10 + spot * 0.5, lng: 70 + spot * 0.5 };
  const r = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders: n.riders ?? 0, restaurants: n.restaurants ?? 1, customers: n.customers ?? 1, near, rider_capacity: n.capacity ?? 2 } });
  if (r.statusCode !== 200) throw new Error(r.body);
  return r.json() as { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };
}

export async function req(method: string, url: string, token?: string, payload?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method: method as any, url, payload: payload as any, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  let body: any = null;
  try {
    body = r.json();
  } catch {
    body = r.body;
  }
  return { status: r.statusCode, body, headers: r.headers };
}

export async function webhook(orderId: string, amount: number, id = `evt_${orderId}`, t?: number) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return app.inject({ method: 'POST', url: '/api/payments/webhook', payload: raw, headers: { 'content-type': 'application/json', 'x-signature': signPayload(raw, 'whsec_aiopen_r2_test', t) } });
}

/** Create an order and drive it to READY (paid, accepted). */
export async function readyOrder(a: { restaurants: Actor[]; customers: Actor[] }, i = 0) {
  const rest = a.restaurants[i % a.restaurants.length]!;
  const cust = a.customers[i % a.customers.length]!;
  const c = await req('POST', '/api/orders', cust.token, { restaurant_id: rest.id, items: [{ name: 'x', price: 100, qty: 1 }], delivery: cust.location }, { 'idempotency-key': `k-${Math.random()}` });
  if (c.status !== 201) throw new Error(JSON.stringify(c.body));
  await webhook(c.body.id, c.body.total);
  const acc = await req('POST', `/api/orders/${c.body.id}/status`, rest.token, { status: 'ACCEPTED' });
  if (acc.status !== 200) throw new Error(JSON.stringify(acc.body));
  const rd = await req('POST', `/api/orders/${c.body.id}/status`, rest.token, { status: 'READY' });
  if (rd.status !== 200) throw new Error(JSON.stringify(rd.body));
  return { order: rd.body, rest, cust };
}

/** Insert a PENDING offer directly (bypasses matching) for targeted race tests. */
export async function forceOffer(orderId: string, riderId: string, expiresInMs = 30_000) {
  const { newId } = await import('../../src/common/ids.ts');
  const id = newId();
  await pool.query(`INSERT INTO offers (id, order_id, rider_id, expires_at) VALUES ($1,$2,$3, now() + make_interval(secs => $4))`, [id, orderId, riderId, expiresInMs / 1000]);
  return id;
}

export async function invariantsOk() {
  const { runInvariants } = await import('../../src/modules/admin/invariants.ts');
  const r = await runInvariants();
  return { ok: r.ok, r };
}
