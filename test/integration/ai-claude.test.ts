/**
 * The Claude path of the support agent, end to end over HTTP, against a local
 * fake of the Anthropic Messages API (real SDK, real tool loop, real verifier).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

type Reply = { status?: number; body: any };
const queue: Reply[] = [];
const requests: any[] = [];
let server: http.Server;
let h: typeof import('./helpers.ts');

const msg = (content: any[], stop: string) => ({ id: `msg_${Math.random()}`, type: 'message', role: 'assistant', model: 'claude-test', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
const toolUse = (name: string, input: any) => ({ body: msg([{ type: 'tool_use', id: `tu_${Math.random()}`, name, input }], 'tool_use') });
const final = (obj: any) => ({ body: msg([{ type: 'text', text: JSON.stringify(obj) }], 'end_turn') });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(b || '{}') });
      const r = queue.shift() ?? { status: 500, body: { type: 'error', error: { type: 'api_error', message: 'queue empty' } } };
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  h = await import('./helpers.ts');
  await h.setupApp();
});
afterAll(async () => {
  await h.teardown();
  server.close();
});

async function acceptedOrder() {
  const a = await h.actors({});
  const c = await h.req('POST', '/api/orders', a.customers[0]!.token, { restaurant_id: a.restaurants[0]!.id, items: [{ price: 120, qty: 1 }] }, { 'idempotency-key': `ai-${Math.random()}` });
  await h.webhook(c.body.id, c.body.total);
  await h.req('POST', `/api/orders/${c.body.id}/status`, a.restaurants[0]!.token, { status: 'ACCEPTED' });
  return { order: c.body, cust: a.customers[0]! };
}

describe('AI support via Anthropic Claude (tool use + grounding verifier)', () => {
  it('runs the tool loop, feeds real data back to Claude, returns its verified answer', async () => {
    const { order, cust } = await acceptedOrder();
    requests.length = 0;
    queue.push(toolUse('get_order', { order_id: order.id }), final({ answer: 'Your order is being prepared by the restaurant right now.', claims: { status: 'ACCEPTED', eta_minutes: null, reason_codes: [] } }));
    const r = await h.req('POST', '/api/support/ask', cust.token, { question: 'where is my order?', order_id: order.id });
    expect(r.status).toBe(200);
    expect(r.body.grounding).toMatchObject({ mode: 'llm', provider: 'anthropic', verified: true });
    expect(r.body.answer).toBe('Your order is being prepared by the restaurant right now.');
    expect(r.body.status).toBe('ACCEPTED');
    // The request really went to the Messages API with tools + system prompt + API key...
    expect(requests[0].url).toBe('/v1/messages');
    expect(requests[0].headers['x-api-key'] ?? requests[0].headers['authorization']).toMatch(/sk-ant-test-key/);
    expect(requests[0].body.tools.map((t: any) => t.name)).toEqual(['list_my_active_orders', 'get_order', 'get_tracking', 'get_delay_analysis']);
    expect(requests[0].body.system).toMatch(/Use ONLY facts returned by tools/);
    // ...and the tool result Claude received is the real order status from the database.
    const toolResult = requests[1].body.messages.at(-1).content[0];
    expect(toolResult.type).toBe('tool_result');
    expect(JSON.parse(toolResult.content).status).toBe('ACCEPTED');
  });

  it('catches an invented status, makes Claude retry, and returns the corrected answer', async () => {
    const { order, cust } = await acceptedOrder();
    requests.length = 0;
    queue.push(final({ answer: 'Great news, your order has been delivered!', claims: { status: 'DELIVERED' } }), final({ answer: 'The kitchen is preparing your order.', claims: { status: 'ACCEPTED' } }));
    const r = await h.req('POST', '/api/support/ask', cust.token, { question: 'is it here yet?', order_id: order.id });
    expect(r.body.grounding.mode).toBe('llm_retry');
    expect(r.body.answer).toBe('The kitchen is preparing your order.');
    expect(r.body.grounding.issues_found_and_corrected.join(' ')).toMatch(/DELIVERED|delivered/);
    expect(JSON.stringify(requests[1].body.messages)).toMatch(/contradicted the data/);
  });

  it('if Claude keeps lying, the customer gets a grounded template answer instead', async () => {
    const { order, cust } = await acceptedOrder();
    queue.push(final({ answer: 'It was delivered.', claims: { status: 'DELIVERED' } }), final({ answer: 'Delivered already!', claims: { status: 'DELIVERED' } }));
    const r = await h.req('POST', '/api/support/ask', cust.token, { question: 'where is my food', order_id: order.id });
    expect(r.body.fallback_used).toBe(true);
    expect(r.body.status).toBe('ACCEPTED');
    expect(r.body.answer).not.toMatch(/delivered/i);
  });

  it('Claude API error (e.g. bad key) -> 200 with a grounded fallback, error visible only to admins', async () => {
    const { order, cust } = await acceptedOrder();
    queue.push({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } });
    const r = await h.req('POST', '/api/support/ask', cust.token, { question: 'where is my order', order_id: order.id });
    expect(r.status).toBe(200);
    expect(r.body.fallback_used).toBe(true);
    expect(r.body.llm_error).toBeUndefined();
    expect(r.body.answer).toMatch(/being prepared/);
  });
});
