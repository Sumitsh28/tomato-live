/**
 * End-to-end smoke test that replays what the evaluator does, against any URL:
 *   BASE_URL=https://your-host npm run smoke
 * Prints a pass/fail table and exits non-zero on any failure.
 */
import { api, pay, sign, openSse, sleep, step, adminToken, type SseEvent, BASE } from './lib.ts';

const results: { name: string; ok: boolean; info?: string }[] = [];
function check(name: string, ok: boolean, info?: unknown) {
  results.push({ name, ok, info: info === undefined ? undefined : typeof info === 'string' ? info : JSON.stringify(info).slice(0, 160) });
}

async function main() {
  // A fresh spot per run, so riders left over from earlier runs aren't the nearest.
  const near = { lat: 12.9 + Math.random() * 0.5, lng: 77.4 + Math.random() * 0.5 };
  const actors = await api('POST', '/api/eval/actors', { body: { riders: 4, restaurants: 1, customers: 2, near, rider_capacity: 2 } });
  check('eval actors created', actors.status === 200 && actors.body.riders.length === 4 && actors.body.riders[0].capacity === 2, actors.status);
  const riders = actors.body.riders as { id: string; token: string; location: any }[];
  const rest = actors.body.restaurants[0];
  const [cust, cust2] = actors.body.customers;

  // Auth and validation
  check('no token -> 401', (await api('POST', '/api/orders', { body: {} })).status === 401);
  const wrongRole = await api('POST', '/api/orders', { token: riders[0]!.token, body: {}, headers: { 'idempotency-key': 'x' } });
  check('rider cannot create order -> 403', wrongRole.status === 403, wrongRole.body?.error?.code);
  const noKey = await api('POST', '/api/orders', { token: cust.token, body: { restaurant_id: rest.id, items: [{ name: 'Dosa', price: 120, qty: 2 }] } });
  check('missing Idempotency-Key -> 400', noKey.status === 400 && noKey.body.error.code === 'IDEMPOTENCY_KEY_REQUIRED', noKey.body?.error?.code);
  const bad = await api('POST', '/api/orders', { token: cust.token, body: { restaurant_id: rest.id, items: [{ name: 'X', price: -1, qty: 1 }] }, headers: { 'idempotency-key': 'bad-1' } });
  check('invalid body -> 400 VALIDATION_ERROR', bad.status === 400 && bad.body.error.code === 'VALIDATION_ERROR' && typeof bad.body.error.request_id === 'string');

  // Pings so riders are fresh
  for (const r of riders) await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: r.location.lat, lng: r.location.lng } });

  // Idempotent create
  const key = `smoke-${Date.now()}`;
  const body = { restaurant_id: rest.id, items: [{ name: 'Masala Dosa', price: 120, qty: 2 }, { name: 'Filter Coffee', price: 40, qty: 1 }], delivery: cust.location };
  const parallel = await Promise.all(Array.from({ length: 8 }, () => api('POST', '/api/orders', { token: cust.token, body, headers: { 'idempotency-key': key } })));
  const ids = new Set(parallel.map((p) => p.body?.id));
  check('8 parallel creates, same key -> one order', ids.size === 1 && parallel.every((p) => p.status === 201), [...ids]);
  const order = parallel[0]!.body;
  check('order JSON has id, status, total', order.id && order.status === 'PLACED' && order.total === 280, { status: order.status, total: order.total });
  const reuse = await api('POST', '/api/orders', { token: cust.token, body: { ...body, items: [{ name: 'Idli', price: 60, qty: 1 }] }, headers: { 'idempotency-key': key } });
  check('same key, different body -> 422', reuse.status === 422, reuse.body?.error?.code);

  // Access control
  const peek = await api('GET', `/api/orders/${order.id}`, { token: cust2.token });
  check("other customer can't read order -> 403", peek.status === 403);

  // State machine + payment gating
  const early = await api('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'ACCEPTED' } });
  check('accept before payment -> 409 PAYMENT_REQUIRED_FIRST', early.status === 409 && early.body.error.code === 'PAYMENT_REQUIRED_FIRST', early.body?.error?.code);
  const skip = await api('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'READY' } });
  check('PLACED -> READY -> 409 ILLEGAL_TRANSITION', skip.status === 409 && skip.body.error.code === 'ILLEGAL_TRANSITION', skip.body?.error?.code);

  // Webhooks
  const raw = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const forged = await api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sign(raw, undefined, 'whsec_wrong') } });
  check('forged webhook -> 401', forged.status === 401, forged.body?.error?.code);
  const tampered = await api('POST', '/api/payments/webhook', { raw: raw.replace(String(order.total), '1'), headers: { 'x-signature': sign(raw) } });
  check('tampered body -> 401', tampered.status === 401);
  const stale = await api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sign(raw, Math.floor(Date.now() / 1000) - 3600) } });
  check('stale timestamp (replay of old capture) -> 401', stale.status === 401, stale.body?.error?.code);
  const noSig = await api('POST', '/api/payments/webhook', { raw });
  check('missing signature -> 400', noSig.status === 400);
  const sig = sign(raw);
  const ok = await api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sig } });
  check('valid webhook -> 200 PAID', ok.status === 200 && ok.body.payment_status === 'PAID', ok.body);
  const replay = await api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sig } });
  check('exact replay -> rejected (409), no double effect', replay.status === 409, replay.body?.error?.code);

  // Restaurant flow
  const acc = await api('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'accepted' } });
  check('restaurant accepts after payment', acc.status === 200 && acc.body.status === 'ACCEPTED', acc.body?.error ?? acc.body.status);
  const custCancel = await api('POST', `/api/orders/${order.id}/status`, { token: riders[0]!.token, body: { status: 'PICKED_UP' } });
  check('rider cannot pick up unassigned order -> 403/409', [403, 409].includes(custCancel.status), custCancel.status);

  // Live tracking
  const events: SseEvent[] = [];
  const sse = openSse(`/api/orders/${order.id}/track`, cust.token, (e) => events.push(e));
  await sleep(400);
  check('SSE snapshot received', events[0]?.event === 'snapshot' && events[0]?.data?.id === order.id, events[0]?.event);

  const ready = await api('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'READY' } });
  check('restaurant marks READY', ready.status === 200);

  // Find the offer
  let offer = null as { rider: (typeof riders)[number]; offer_id: string } | null;
  const t0 = Date.now();
  while (!offer && Date.now() - t0 < 10_000) {
    for (const r of riders) {
      const o = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
      const hit = o.body.offers?.find((x: any) => x.order_id === order.id);
      if (hit) offer = { rider: r, offer_id: hit.offer_id };
    }
    if (!offer) await sleep(150);
  }
  check('offer created for nearest rider', !!offer, offer ? `${Date.now() - t0} ms` : 'none');
  if (!offer) return;
  const others = riders.filter((r) => r.id !== offer!.rider.id);
  const steal = await api('POST', `/api/riders/${others[0]!.id}/offers/${offer.offer_id}/accept`, { token: others[0]!.token });
  check("another rider can't accept this offer -> 404", steal.status === 404, steal.status);
  const [a1, a2] = await Promise.all([
    api('POST', `/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`, { token: offer.rider.token }),
    api('POST', `/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`, { token: offer.rider.token }),
  ]);
  check('accept -> 200 (parallel retry is idempotent)', a1.status === 200 && a2.status === 200 && a1.body.order.rider_id === offer.rider.id, [a1.status, a2.status]);

  // Ride: restaurant, pickup, customer, deliver
  let pos = { lat: offer.rider.location.lat, lng: offer.rider.location.lng };
  const target1 = order.pickup;
  for (let i = 0; i < 40; i++) {
    const s = step(pos, target1, 250);
    pos = { lat: s.lat, lng: s.lng };
    await api('POST', `/api/riders/${offer.rider.id}/location`, { token: offer.rider.token, body: { lat: pos.lat, lng: pos.lng, ts: Date.now() } });
    await sleep(80);
    if (s.arrived) break;
  }
  const pick = await api('POST', `/api/orders/${order.id}/status`, { token: offer.rider.token, body: { status: 'PICKED_UP' } });
  check('assigned rider picks up', pick.status === 200, pick.body?.error?.code);
  const etas: number[] = [];
  for (let i = 0; i < 60; i++) {
    const s = step(pos, order.drop, 200);
    pos = { lat: s.lat, lng: s.lng };
    await api('POST', `/api/riders/${offer.rider.id}/location`, { token: offer.rider.token, body: { lat: pos.lat, lng: pos.lng, ts: Date.now() } });
    await sleep(1050); // stay above the 1 event/s throttle
    const last = [...events].reverse().find((e) => e.event === 'location');
    if (last) etas.push(last.data.eta_seconds);
    if (s.arrived) break;
  }
  const support = await api('POST', '/api/support/ask', { token: cust.token, body: { question: 'where is my order?', order_id: order.id } });
  check('support answers from real data', support.status === 200 && support.body.status === 'PICKED_UP' && support.body.grounding.verified, support.body.answer);
  const del = await api('POST', `/api/orders/${order.id}/status`, { token: offer.rider.token, body: { status: 'DELIVERED' } });
  check('assigned rider delivers', del.status === 200 && del.body.status === 'DELIVERED');
  const after = await api('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'CANCELLED' } });
  check('terminal order cannot change -> 409', after.status === 409);
  await sleep(600);
  sse.close();

  const types = new Set(events.map((e) => e.event));
  check('SSE: rider_assigned, location, status, end', ['rider_assigned', 'location', 'status', 'end'].every((t) => types.has(t)), [...types]);
  const decreasing = etas.length >= 3 && etas[etas.length - 1]! < etas[0]!;
  check('ETA falls as rider approaches', decreasing, etas.slice(0, 3).concat(etas.slice(-3)));
  check('every SSE event has an id (resumable)', events.filter((e) => e.event !== 'end').every((e) => e.id || e.event === 'snapshot'));

  const inv = await api('GET', '/api/admin/invariants', { token: await adminToken() });
  check('invariants: zero violations', inv.body.ok === true, inv.body.total_violations);
  const docs = await api('GET', '/docs/json');
  check('OpenAPI at /docs', docs.status === 200 && docs.body.openapi?.startsWith('3.'), docs.body.openapi);
}

main()
  .catch((err) => check('smoke run crashed', false, String(err?.stack ?? err)))
  .finally(() => {
    const pad = Math.max(...results.map((r) => r.name.length));
    console.log(`\nSmoke test against ${BASE}\n`);
    for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(pad)}  ${r.info ?? ''}`);
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  });
