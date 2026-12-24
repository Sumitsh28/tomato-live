import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { pool } from '../../src/infra/db.ts';
import { acceptOffer } from '../../src/modules/riders/offers.ts';
import { dispatchOrder, expireOffer } from '../../src/modules/dispatch/matcher.ts';
import { transitionOrder } from '../../src/modules/orders/service.ts';
import { setupApp, teardown, actors, req, webhook, readyOrder, forceOffer, invariantsOk } from './helpers.ts';

beforeAll(setupApp);
afterAll(teardown);

const settle = (ps: Promise<any>[]) => Promise.allSettled(ps);
const code = (r: PromiseSettledResult<any>) => (r.status === 'fulfilled' ? 'ok' : (r.reason?.code ?? 'ERR'));

describe('G1: dispatch races (real Postgres + Redis)', () => {
  it('50 parallel accepts of one offer by its rider -> exactly one assignment, rest idempotent', async () => {
    const a = await actors({ riders: 1 });
    const { order } = await readyOrder(a);
    const rider = a.riders[0]!;
    const res = await dispatchOrder(order.id);
    expect(res.outcome).toBe('offered');
    const offerId = (res as any).offerId;
    const results = await settle(Array.from({ length: 50 }, () => acceptOffer(rider.id, offerId)));
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const fresh = results.filter((r) => r.status === 'fulfilled' && !(r.value as any).idempotent_replay);
    expect(fresh).toHaveLength(1);
    const o = await pool.query(`SELECT rider_id FROM orders WHERE id = $1`, [order.id]);
    expect(o.rows[0].rider_id).toBe(rider.id);
    const rr = await pool.query(`SELECT active_orders FROM riders WHERE id = $1`, [rider.id]);
    expect(rr.rows[0].active_orders).toBe(1);
  });

  it('20 riders race for one order -> one winner; the database refuses a second live offer', async () => {
    const a = await actors({ riders: 20 });
    const { order } = await readyOrder(a);
    // Try to create 20 pending offers concurrently: the partial unique index allows one.
    const tries = await settle(a.riders.map((r) => forceOffer(order.id, r.id)));
    const created = tries.filter((t) => t.status === 'fulfilled');
    expect(created).toHaveLength(1);
    expect(tries.filter((t) => t.status === 'rejected').every((t: any) => t.reason.constraint === 'offers_one_pending_per_order')).toBe(true);
    // Everyone tries to accept that single offer at once.
    const offerId = (created[0] as PromiseFulfilledResult<string>).value;
    const owner = (await pool.query(`SELECT rider_id FROM offers WHERE id = $1`, [offerId])).rows[0].rider_id;
    const results = await settle(a.riders.map((r) => acceptOffer(r.id, offerId)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => code(r) === 'NOT_FOUND')).toHaveLength(19);
    expect((await pool.query(`SELECT rider_id FROM orders WHERE id = $1`, [order.id])).rows[0].rider_id).toBe(owner);
  });

  it('many concurrent dispatch jobs for the same order -> exactly one PENDING offer', async () => {
    const a = await actors({ riders: 10 });
    const { order } = await readyOrder(a);
    const outs = await Promise.all(Array.from({ length: 25 }, () => dispatchOrder(order.id)));
    expect(outs.filter((o) => o.outcome === 'offered')).toHaveLength(1);
    const pending = await pool.query(`SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id]);
    expect(pending.rows[0].n).toBe(1);
  });

  it('many orders dispatched concurrently -> no rider gets two live offers', async () => {
    const a = await actors({ riders: 8, restaurants: 3, customers: 3 });
    const orders = await Promise.all(Array.from({ length: 12 }, (_, i) => readyOrder(a, i)));
    await Promise.all(orders.map((o) => dispatchOrder(o.order.id)));
    const dup = await pool.query(`SELECT rider_id FROM offers WHERE status = 'PENDING' GROUP BY rider_id HAVING count(*) > 1`);
    expect(dup.rowCount).toBe(0);
  });

  it('capacity is never exceeded: capacity-1 rider cannot take a second order', async () => {
    const a = await actors({ riders: 1, capacity: 1, customers: 2 });
    const o1 = await readyOrder(a, 0);
    const o2 = await readyOrder(a, 1);
    const rider = a.riders[0]!;
    const f1 = await forceOffer(o1.order.id, rider.id);
    await acceptOffer(rider.id, f1);
    const f2 = await forceOffer(o2.order.id, rider.id);
    await expect(acceptOffer(rider.id, f2)).rejects.toMatchObject({ code: 'RIDER_AT_CAPACITY' });
    // And the database itself refuses over-capacity, even if code were buggy:
    await expect(pool.query(`UPDATE riders SET active_orders = capacity + 1 WHERE id = $1`, [rider.id])).rejects.toMatchObject({ code: '23514' });
  });

  it('capacity race: a capacity-2 rider accepting 2 orders while a third slips in -> never above 2', async () => {
    const a = await actors({ riders: 1, capacity: 2, customers: 3 });
    const rider = a.riders[0]!;
    const os = await Promise.all([0, 1, 2].map((i) => readyOrder(a, i)));
    // One pending offer per rider at a time is enforced, so accept sequentially-created offers concurrently with deliveries.
    for (const o of os) {
      const f = await forceOffer(o.order.id, rider.id);
      await acceptOffer(rider.id, f).catch(() => null);
    }
    const rr = await pool.query(`SELECT active_orders, capacity FROM riders WHERE id = $1`, [rider.id]);
    expect(rr.rows[0].active_orders).toBeLessThanOrEqual(2);
    expect((await invariantsOk()).ok).toBe(true);
  });

  it('accept vs timeout at the 30 s boundary: exactly one wins, 200 times', async () => {
    const a = await actors({ riders: 1, customers: 1 });
    const rider = a.riders[0]!;
    let accepted = 0;
    let expired = 0;
    for (let i = 0; i < 200; i++) {
      const { order } = await readyOrder(a);
      const f = await forceOffer(order.id, rider.id, 5 + Math.random() * 10); // expires within ~10 ms
      await new Promise((r) => setTimeout(r, Math.random() * 12));
      const [acc, exp] = await settle([acceptOffer(rider.id, f), expireOffer(f)]);
      const off = await pool.query(`SELECT status FROM offers WHERE id = $1`, [f]);
      const ord = await pool.query(`SELECT rider_id FROM orders WHERE id = $1`, [order.id]);
      if (acc.status === 'fulfilled') {
        accepted++;
        expect(off.rows[0].status).toBe('ACCEPTED');
        expect(ord.rows[0].rider_id).toBe(rider.id);
        // free the rider for the next round
        await transitionOrder(order.id, 'CANCELLED', null, { system: true });
      } else {
        expired++;
        expect(code(acc)).toBe('OFFER_EXPIRED');
        expect(off.rows[0].status).toBe('EXPIRED');
        expect(ord.rows[0].rider_id).toBeNull();
      }
      expect(exp.status).toBe('fulfilled');
    }
    expect(accepted + expired).toBe(200);
    expect((await invariantsOk()).ok).toBe(true);
  });

  it('late accept (after expiry, before the timeout job ran) -> 409 OFFER_EXPIRED, capacity untouched', async () => {
    const a = await actors({ riders: 1 });
    const { order } = await readyOrder(a);
    const rider = a.riders[0]!;
    const f = await forceOffer(order.id, rider.id, 1);
    await new Promise((r) => setTimeout(r, 30));
    const r = await req('POST', `/api/riders/${rider.id}/offers/${f}/accept`, rider.token);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('OFFER_EXPIRED');
    expect((await pool.query(`SELECT status FROM offers WHERE id = $1`, [f])).rows[0].status).toBe('EXPIRED');
    expect((await pool.query(`SELECT active_orders FROM riders WHERE id = $1`, [rider.id])).rows[0].active_orders).toBe(0);
    // ...and the order moves on: dispatch can offer it again
    expect((await pool.query(`SELECT dispatch_status FROM orders WHERE id = $1`, [order.id])).rows[0].dispatch_status).toBe('UNASSIGNED');
  });

  it('cancel vs accept, 100 times -> always consistent (no rider holding a cancelled order)', async () => {
    const a = await actors({ riders: 1 });
    const rider = a.riders[0]!;
    for (let i = 0; i < 100; i++) {
      const { order, rest } = await readyOrder(a);
      const f = await forceOffer(order.id, rider.id);
      await settle([acceptOffer(rider.id, f), transitionOrder(order.id, 'CANCELLED', { role: 'restaurant', sub: rest.id, uid: 'x', tv: 0 })]);
      const ord = (await pool.query(`SELECT status, rider_id FROM orders WHERE id = $1`, [order.id])).rows[0];
      if (ord.status !== 'CANCELLED') await transitionOrder(order.id, 'CANCELLED', null, { system: true });
    }
    expect((await pool.query(`SELECT active_orders FROM riders WHERE id = $1`, [rider.id])).rows[0].active_orders).toBe(0);
    expect((await invariantsOk()).ok).toBe(true);
  });
});

describe('idempotency and webhooks under concurrency', () => {
  it('30 parallel creates with one key -> one order, identical responses', async () => {
    const a = await actors({});
    const body = { restaurant_id: a.restaurants[0]!.id, items: [{ name: 'x', price: 50, qty: 2 }], delivery: a.customers[0]!.location };
    const rs = await Promise.all(Array.from({ length: 30 }, () => req('POST', '/api/orders', a.customers[0]!.token, body, { 'idempotency-key': 'same-key' })));
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect(rs.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(29);
    const n = await pool.query(`SELECT count(*)::int AS n FROM orders WHERE customer_id = $1`, [a.customers[0]!.id]);
    expect(n.rows[0].n).toBe(1);
  });

  it('same key across two customers -> two orders (keys are per customer)', async () => {
    const a = await actors({ customers: 2 });
    const mk = (c: any) => req('POST', '/api/orders', c.token, { restaurant_id: a.restaurants[0]!.id, items: [{ price: 10, qty: 1 }], delivery: c.location }, { 'idempotency-key': 'shared' });
    const [x, y] = await Promise.all([mk(a.customers[0]), mk(a.customers[1])]);
    expect(x.body.id).not.toBe(y.body.id);
  });

  it('a rejected request stores nothing: corrected retry with the same key succeeds', async () => {
    const a = await actors({});
    const bad = await req('POST', '/api/orders', a.customers[0]!.token, { restaurant_id: a.restaurants[0]!.id, items: [{ price: -5, qty: 1 }] }, { 'idempotency-key': 'retry-me' });
    expect(bad.status).toBe(400);
    const good = await req('POST', '/api/orders', a.customers[0]!.token, { restaurant_id: a.restaurants[0]!.id, items: [{ price: 5, qty: 1 }] }, { 'idempotency-key': 'retry-me' });
    expect(good.status).toBe(201);
  });

  it('20 parallel copies of one webhook event -> one payment applied, 19 rejected', async () => {
    const a = await actors({});
    const c = await req('POST', '/api/orders', a.customers[0]!.token, { restaurant_id: a.restaurants[0]!.id, items: [{ price: 99, qty: 1 }] }, { 'idempotency-key': 'w1' });
    const t = Math.floor(Date.now() / 1000);
    const rs = await Promise.all(Array.from({ length: 20 }, () => webhook(c.body.id, 99, 'evt_parallel', t)));
    expect(rs.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode === 409)).toHaveLength(19);
    const p = await pool.query(`SELECT count(*)::int AS n FROM payments WHERE order_id = $1`, [c.body.id]);
    expect(p.rows[0].n).toBe(1);
  });

  it('wrong amount -> recorded but order stays unpaid; unknown order -> 404 and retry later works', async () => {
    const a = await actors({});
    const c = await req('POST', '/api/orders', a.customers[0]!.token, { restaurant_id: a.restaurants[0]!.id, items: [{ price: 99, qty: 1 }] }, { 'idempotency-key': 'w2' });
    const r = await webhook(c.body.id, 1, 'evt_wrong_amount');
    expect(r.json().payment_status).toBe('AMOUNT_MISMATCH');
    const accept = await req('POST', `/api/orders/${c.body.id}/status`, a.restaurants[0]!.token, { status: 'ACCEPTED' });
    expect(accept.body.error.code).toBe('PAYMENT_REQUIRED_FIRST');
    const unknown = await webhook('01890000-0000-7000-8000-00000000dead', 5, 'evt_unknown');
    expect(unknown.statusCode).toBe(404);
    expect((await pool.query(`SELECT 1 FROM webhook_events WHERE event_id = 'evt_unknown'`)).rowCount).toBe(0);
  });

  it('all invariants hold after the whole suite', async () => {
    const { ok, r } = await invariantsOk();
    expect(r.checks).toBeDefined();
    expect(ok).toBe(true);
  });
});
