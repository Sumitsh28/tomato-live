/**
 * Load simulator (G2): moving riders, a stream of orders, and (with --hostile)
 * the adversarial behaviour an evaluator uses to provoke double assignment.
 *
 *   npm run simulate -- --riders 100 --orders 200
 *   npm run simulate -- --riders 100 --orders 300 --duration 120 --hostile     (evaluator profile)
 *
 * Flags: --riders N --orders N --restaurants N --customers N --duration S (spread order creation)
 *        --accept-rate 0..1 --speed KMH --ping-ms MS --hostile --timeout S --base-url URL
 */
import { api, pay, sleep, step, pct, adminToken, BASE } from './lib.ts';

const args = process.argv.slice(2);
const flag = (name: string, def: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : def;
};
const has = (name: string) => args.includes(`--${name}`);
if (args.includes('--base-url')) process.env.BASE_URL = args[args.indexOf('--base-url') + 1];

const N_RIDERS = flag('riders', 100);
const N_ORDERS = flag('orders', 200);
const N_REST = flag('restaurants', 20);
const N_CUST = flag('customers', 60);
const DURATION_S = flag('duration', 60);
const ACCEPT_RATE = flag('accept-rate', 0.85);
const SPEED_KMH = flag('speed', 40);
const PING_MS = flag('ping-ms', 3000);
const HOSTILE = has('hostile');
const ALLOW_NET = has('allow-network-errors'); // chaos runs: the server is killed on purpose
const TIMEOUT_S = flag('timeout', DURATION_S + 420);

type Actor = { id: string; token: string; location: { lat: number; lng: number }; capacity?: number };
type Task = { orderId: string; kind: 'pickup' | 'drop'; at: { lat: number; lng: number } };

const stats = {
  http: new Map<number, number>(),
  errors5xx: [] as string[],
  networkErrors: 0,
  readyAt: new Map<string, number>(),
  offeredAt: new Map<string, number>(),
  assignedAt: new Map<string, number>(),
  deliveredAt: new Map<string, number>(),
  acceptWinners: new Map<string, Set<string>>(), // order -> riders that got 200
  riderHolding: new Map<string, Set<string>>(),
  overCapacityEvents: [] as string[],
  lateAcceptAttempts: 0,
  lateAcceptRejected: 0,
  stealAttempts: 0,
  stealRejected: 0,
  dupAccepts: 0,
  cancelled: 0,
  cancelledIds: new Set<string>(),
  batched: new Set<string>(),
  offersSeen: 0,
};

const near = { lat: 12.9716 + (Math.random() - 0.5) * 0.2, lng: 77.5946 + (Math.random() - 0.5) * 0.2 };
let running = true;
const allOffers = new Map<string, { orderId: string; riderId: string; seenAt: number }>();

async function call(method: string, path: string, opts: Parameters<typeof api>[2] = {}) {
  const r = await api(method, path, opts).catch((err) => ({ status: 0, body: { error: String(err) }, headers: new Headers(), ms: 0 }));
  stats.http.set(r.status, (stats.http.get(r.status) ?? 0) + 1);
  if (r.status === 0) stats.networkErrors++;
  if (r.status >= 500 || (r.status === 0 && !ALLOW_NET)) stats.errors5xx.push(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} -> ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
  return r;
}

function recordAccept(orderId: string, rider: Actor) {
  const w = stats.acceptWinners.get(orderId) ?? new Set();
  w.add(rider.id);
  stats.acceptWinners.set(orderId, w);
  const h = stats.riderHolding.get(rider.id) ?? new Set();
  // A cancelled order frees the rider's slot on the server immediately: mirror that here.
  for (const o of h) if (stats.cancelledIds.has(o)) h.delete(o);
  h.add(orderId);
  stats.riderHolding.set(rider.id, h);
  if (h.size > (rider.capacity ?? 2)) stats.overCapacityEvents.push(`${rider.id} holds ${h.size}`);
  if (!stats.assignedAt.has(orderId)) stats.assignedAt.set(orderId, Date.now());
}

async function riderAgent(r: Actor, everyone: Actor[]) {
  let pos = { ...r.location };
  const tasks: Task[] = [];
  let lastPing = 0;
  const stepM = (SPEED_KMH * 1000 * (PING_MS / 1000)) / 3600;
  await sleep(Math.random() * PING_MS);
  while (running) {
    const now = Date.now();
    // Move + ping on schedule
    if (now - lastPing >= PING_MS) {
      lastPing = now;
      const target = tasks[0];
      if (target) {
        const s = step(pos, target.at, stepM);
        pos = { lat: s.lat, lng: s.lng };
        if (s.arrived) {
          tasks.shift();
          const res = await call('POST', `/api/orders/${target.orderId}/status`, { token: r.token, body: { status: target.kind === 'pickup' ? 'PICKED_UP' : 'DELIVERED' } });
          if (target.kind === 'drop' && res.status === 200) {
            stats.deliveredAt.set(target.orderId, Date.now());
            stats.riderHolding.get(r.id)?.delete(target.orderId);
          }
          if (res.status === 409 && res.body?.error?.code === 'ILLEGAL_TRANSITION') {
            // order was cancelled meanwhile: drop remaining tasks for it
            for (let i = tasks.length - 1; i >= 0; i--) if (tasks[i]!.orderId === target.orderId) tasks.splice(i, 1);
            stats.riderHolding.get(r.id)?.delete(target.orderId);
          }
        }
      }
      await call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: pos.lat, lng: pos.lng, ts: Date.now(), heading: 0 } });
    }
    // Poll offers like the evaluator does
    const o = await call('GET', `/api/riders/${r.id}/offers`, { token: r.token });
    for (const off of o.body?.offers ?? []) {
      if (allOffers.has(off.offer_id)) continue;
      allOffers.set(off.offer_id, { orderId: off.order_id, riderId: r.id, seenAt: Date.now() });
      stats.offersSeen++;
      if (!stats.offeredAt.has(off.order_id)) stats.offeredAt.set(off.order_id, Date.now());
      if (off.batch_with) stats.batched.add(off.order_id);
      void handleOffer(r, off, tasks, everyone);
    }
    await sleep(700 + Math.random() * 400);
  }
}

async function handleOffer(r: Actor, off: any, tasks: Task[], everyone: Actor[]) {
  const roll = Math.random();
  if (HOSTILE && roll < 0.06) {
    // Late accept: wait past the 30 s window, then try.
    stats.lateAcceptAttempts++;
    await sleep(31_000);
    const res = await call('POST', `/api/riders/${r.id}/offers/${off.offer_id}/accept`, { token: r.token });
    if (res.status === 409) stats.lateAcceptRejected++;
    else if (res.status === 200) {
      recordAccept(off.order_id, r);
      addTasks(off, tasks);
    }
    return;
  }
  if (roll > ACCEPT_RATE) return; // ignore: let it time out
  await sleep(300 + Math.random() * 2500);
  if (HOSTILE) {
    // Another rider tries to steal this offer at the same moment.
    const thief = everyone[Math.floor(Math.random() * everyone.length)]!;
    if (thief.id !== r.id) {
      stats.stealAttempts++;
      void call('POST', `/api/riders/${thief.id}/offers/${off.offer_id}/accept`, { token: thief.token }).then((s) => {
        if (s.status === 200) recordAccept(off.order_id, thief);
        else stats.stealRejected++;
      });
    }
  }
  const n = HOSTILE ? 3 : 1; // hostile: parallel duplicate accepts
  if (n > 1) stats.dupAccepts += n - 1;
  const results = await Promise.all(Array.from({ length: n }, () => call('POST', `/api/riders/${r.id}/offers/${off.offer_id}/accept`, { token: r.token })));
  if (results.some((x) => x.status === 200)) {
    recordAccept(off.order_id, r);
    addTasks(off, tasks);
  }
}

function addTasks(off: any, tasks: Task[]) {
  // Pickups first (in accept order), drops after.
  const firstDrop = tasks.findIndex((t) => t.kind === 'drop');
  const pick: Task = { orderId: off.order_id, kind: 'pickup', at: off.pickup };
  if (firstDrop === -1) tasks.push(pick);
  else tasks.splice(firstDrop, 0, pick);
  tasks.push({ orderId: off.order_id, kind: 'drop', at: off.drop });
}

async function orderFlow(i: number, restaurants: Actor[], customers: Actor[]) {
  const rest = restaurants[i % restaurants.length]!;
  const cust = customers[i % customers.length]!;
  const key = `sim-${Date.now()}-${i}-${Math.random().toString(36).slice(2)}`;
  const body = { restaurant_id: rest.id, items: [{ name: 'Biryani', price: 199, qty: 1 + (i % 2) }, { name: 'Lassi', price: 60, qty: 1 }], delivery: cust.location };
  // Customers double-tap: send the create twice with the same key.
  const [c1, c2] = await Promise.all([
    call('POST', '/api/orders', { token: cust.token, body, headers: { 'idempotency-key': key } }),
    call('POST', '/api/orders', { token: cust.token, body, headers: { 'idempotency-key': key } }),
  ]);
  if (c1.status !== 201) return;
  if (c2.body?.id !== c1.body.id) stats.errors5xx.push(`idempotency broken for ${key}`);
  const order = c1.body;
  // Provider sometimes delivers the webhook twice.
  await pay(order.id, order.total).catch(() => null);
  if (Math.random() < 0.2) await pay(order.id, order.total).catch(() => null);
  await sleep(300 + Math.random() * 1200);
  if (HOSTILE && Math.random() < 0.05) {
    const res = await call('POST', `/api/orders/${order.id}/status`, { token: cust.token, body: { status: 'CANCELLED' } });
    if (res.status === 200) {
      stats.cancelled++;
      stats.cancelledIds.add(order.id);
    }
    return;
  }
  const a = await call('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'ACCEPTED' } });
  if (a.status !== 200) return;
  await sleep(1000 + Math.random() * 4000); // "prep"
  const rd = await call('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'READY' } });
  if (rd.status === 200) stats.readyAt.set(order.id, Date.now());
  if (HOSTILE && Math.random() < 0.04) {
    await sleep(Math.random() * 8000);
    const res = await call('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'CANCELLED', reason: 'out of stock' } });
    if (res.status === 200) {
      stats.cancelled++;
      stats.cancelledIds.add(order.id);
    }
  }
}

async function main() {
  console.log(`Simulator -> ${BASE}: ${N_RIDERS} riders, ${N_ORDERS} orders over ${DURATION_S}s, ${HOSTILE ? 'HOSTILE' : 'normal'} mode`);
  const actors = await call('POST', '/api/eval/actors', { body: { riders: N_RIDERS, restaurants: N_REST, customers: N_CUST, near, rider_capacity: 2 } });
  if (actors.status !== 200) throw new Error(`eval hook failed: ${actors.status} ${JSON.stringify(actors.body)}`);
  const riders: Actor[] = actors.body.riders;
  const restaurants: Actor[] = actors.body.restaurants;
  const customers: Actor[] = actors.body.customers;
  const t0 = Date.now();

  const riderLoops = riders.map((r) => riderAgent(r, riders));
  const flows: Promise<void>[] = [];
  for (let i = 0; i < N_ORDERS; i++) {
    flows.push(orderFlow(i, restaurants, customers).catch(() => undefined));
    await sleep((DURATION_S * 1000) / N_ORDERS);
  }
  console.log(`  created ${N_ORDERS} orders in ${((Date.now() - t0) / 1000).toFixed(1)} s, waiting for deliveries...`);
  await Promise.all(flows);

  let admin = '';
  for (let i = 0; i < 30 && !admin; i++) admin = await adminToken().catch(async () => (await sleep(2000), ''));
  const deadline = t0 + TIMEOUT_S * 1000;
  while (Date.now() < deadline) {
    const inv = await call('GET', '/api/admin/invariants', { token: admin });
    if (inv.status !== 200) {
      await sleep(3000);
      continue;
    }
    const open = (inv.body.orders_by_status?.READY ?? 0) + (inv.body.orders_by_status?.PICKED_UP ?? 0) + (inv.body.orders_by_status?.ACCEPTED ?? 0);
    const mine = stats.readyAt.size - stats.deliveredAt.size - stats.cancelled;
    if ((Date.now() - t0) % 15000 < 3100) console.log(`  t+${Math.round((Date.now() - t0) / 1000)}s  open orders: ${open}  undelivered (this run): ${Math.max(0, mine)}`);
    if (mine <= 0 || open === 0) break;
    await sleep(3000);
  }
  running = false;
  await Promise.race([Promise.all(riderLoops), sleep(5000)]);

  const inv = await api('GET', '/api/admin/invariants', { token: admin });
  const doubles = [...stats.acceptWinners.entries()].filter(([, s]) => s.size > 1);
  const offerLat = [...stats.offeredAt.entries()].filter(([o]) => stats.readyAt.has(o)).map(([o, t]) => (t - stats.readyAt.get(o)!) / 1000);
  const assignLat = [...stats.assignedAt.entries()].filter(([o]) => stats.readyAt.has(o)).map(([o, t]) => (t - stats.readyAt.get(o)!) / 1000);

  console.log('\n\n================ RESULT ================');
  console.log(`orders READY: ${stats.readyAt.size}   assigned: ${stats.assignedAt.size}   delivered: ${stats.deliveredAt.size}   cancelled: ${stats.cancelled}   batched: ${stats.batched.size}`);
  console.log(`offers seen: ${stats.offersSeen}`);
  console.log(`READY -> offer seen by rider (s): p50 ${pct(offerLat, 50).toFixed(2)}  p95 ${pct(offerLat, 95).toFixed(2)}  p99 ${pct(offerLat, 99).toFixed(2)}   (includes ~1 s client poll interval)`);
  console.log(`READY -> assigned (s):            p50 ${pct(assignLat, 50).toFixed(2)}  p95 ${pct(assignLat, 95).toFixed(2)}  p99 ${pct(assignLat, 99).toFixed(2)}`);
  if (HOSTILE) {
    console.log(`hostile: duplicate parallel accepts ${stats.dupAccepts}, steal attempts ${stats.stealAttempts} (rejected ${stats.stealRejected}), late accepts ${stats.lateAcceptAttempts} (rejected ${stats.lateAcceptRejected})`);
  }
  console.log(`HTTP status counts: ${JSON.stringify(Object.fromEntries([...stats.http.entries()].sort()))}`);
  if (stats.networkErrors) console.log(`network errors (server unreachable, e.g. during a chaos kill): ${stats.networkErrors}`);
  console.log(`client-side double assignments: ${doubles.length}   over-capacity events: ${stats.overCapacityEvents.length}   5xx/network errors: ${stats.errors5xx.length}`);
  console.log(`server invariants: ok=${inv.body.ok} violations=${inv.body.total_violations} stuck=${inv.body.liveness?.stuck_ready_orders}`);
  if (stats.errors5xx.length) console.log(stats.errors5xx.slice(0, 10).join('\n'));
  const pass = doubles.length === 0 && stats.overCapacityEvents.length === 0 && inv.body.ok && stats.errors5xx.length === 0;
  console.log(pass ? '\nPASS: zero double assignment, zero over-capacity, zero 5xx' : '\nFAIL');
  process.exit(pass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
