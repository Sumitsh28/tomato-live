/**
 * Live AI support check against a deployment (uses the configured provider).
 * Creates a READY order with no riders nearby, backdates it so it is late,
 * then asks "where is my order?" and "why is it late?" and prints the full
 * grounding report (provider, mode, tools called, issues the verifier found).
 *   BASE_URL=... DATABASE_URL=... npx tsx scripts/ai-check.ts
 */
import pg from 'pg';
import { api, pay, adminToken } from './lib.ts';

const near = { lat: 21 + Math.random(), lng: 79 + Math.random() };
const a = (await api('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 1, customers: 1, near } })).body;
const [cust, rest] = [a.customers[0], a.restaurants[0]];
const o = (await api('POST', '/api/orders', { token: cust.token, body: { restaurant_id: rest.id, items: [{ name: 'Paneer Tikka', price: 240, qty: 1 }] }, headers: { 'idempotency-key': `ai-${Date.now()}` } })).body;
await pay(o.id, o.total);
await api('POST', `/api/orders/${o.id}/status`, { token: rest.token, body: { status: 'ACCEPTED' } });
const where = (await api('POST', '/api/support/ask', { token: cust.token, body: { question: 'where is my order?', order_id: o.id } })).body;
console.log('\nQ: where is my order?  (status ACCEPTED)');
console.log(JSON.stringify({ answer: where.answer, status: where.status, grounding: where.grounding }, null, 1));
await api('POST', `/api/orders/${o.id}/status`, { token: rest.token, body: { status: 'READY' } });
if (process.env.DATABASE_URL) {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(`UPDATE orders SET created_at = now() - interval '25 minutes', accepted_at = now() - interval '20 minutes', ready_at = now() - interval '6 minutes', promised_at = now() - interval '5 minutes' WHERE id = $1`, [o.id]);
  await db.end();
}
const admin = await adminToken();
const why = (await api('POST', '/api/support/ask', { token: admin, body: { question: 'why is my order late?', order_id: o.id } })).body;
console.log('\nQ: why is my order late?  (READY, no riders, backdated)');
console.log(JSON.stringify({ answer: why.answer, status: why.status, delay: why.delay, grounding: why.grounding, llm_error: why.llm_error }, null, 1));
await api('POST', `/api/orders/${o.id}/status`, { token: rest.token, body: { status: 'CANCELLED' } });
