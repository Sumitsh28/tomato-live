import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifySignature, signPayload } from '../../src/modules/payments/verify.ts';
import { normalizeCreateOrder, priceOrder } from '../../src/modules/orders/normalize.ts';
import { computeEta, type TrackSnapshot } from '../../src/modules/tracking/eta.ts';
import { planBatch, NORMAL_LIMITS } from '../../src/modules/dispatch/batching.ts';
import { findContradictions, verifyAnswer, templateAnswer, classifyIntent } from '../../src/modules/support/agent.ts';
import { signToken, verifyToken } from '../../src/common/auth.ts';
import { canonicalJson } from '../../src/common/ids.ts';
import { parseTs } from '../../src/modules/riders/location.ts';

const SECRET = 'whsec_aiopen_r2_test';
const now = Math.floor(Date.now() / 1000);
const body = Buffer.from('{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"x","amount":10}}');
const hex = (t: number, b: Buffer | string, s = SECRET) => createHmac('sha256', s).update(`${t}.${b.toString()}`).digest('hex');

describe('webhook signature', () => {
  it('accepts a valid signature (exact spec format)', () => {
    expect(verifySignature(`t=${now},v1=${hex(now, body)}`, body, SECRET, 300).ok).toBe(true);
    expect(verifySignature(signPayload(body.toString(), SECRET, now), body, SECRET, 300).ok).toBe(true);
  });
  it('accepts uppercase hex, spaces, extra parts and a rotated second v1', () => {
    expect(verifySignature(` t=${now} , v1=${hex(now, body).toUpperCase()} `, body, SECRET, 300).ok).toBe(true);
    expect(verifySignature(`t=${now},v0=abc,v1=${'0'.repeat(64)},v1=${hex(now, body)}`, body, SECRET, 300).ok).toBe(true);
  });
  it('rejects a one-byte change to the body', () => {
    const tampered = Buffer.from(body.toString().replace('10', '11'));
    expect(verifySignature(`t=${now},v1=${hex(now, body)}`, tampered, SECRET, 300)).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });
  });
  it('rejects the wrong secret, wrong length and garbage', () => {
    expect(verifySignature(`t=${now},v1=${hex(now, body, 'whsec_other')}`, body, SECRET, 300)).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });
    expect(verifySignature(`t=${now},v1=abcd`, body, SECRET, 300)).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });
    expect(verifySignature(`t=${now},v1=zz`, body, SECRET, 300)).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE_HEADER' });
    expect(verifySignature(undefined, body, SECRET, 300)).toMatchObject({ ok: false, status: 400 });
    expect(verifySignature('nonsense', body, SECRET, 300)).toMatchObject({ ok: false, status: 400 });
  });
  it('rejects old and future timestamps (replay window)', () => {
    const old = now - 301;
    expect(verifySignature(`t=${old},v1=${hex(old, body)}`, body, SECRET, 300)).toMatchObject({ ok: false, code: 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE' });
    const fut = now + 400;
    expect(verifySignature(`t=${fut},v1=${hex(fut, body)}`, body, SECRET, 300)).toMatchObject({ ok: false, code: 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE' });
  });
  it('signature is over the raw bytes, so re-serialised JSON fails', () => {
    const pretty = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
    expect(verifySignature(`t=${now},v1=${hex(now, body)}`, pretty, SECRET, 300).ok).toBe(false);
  });
});

describe('order input normalisation', () => {
  const rid = '01890000-0000-7000-8000-000000000001';
  it('accepts common body shapes', () => {
    expect(normalizeCreateOrder({ restaurant_id: rid, items: [{ name: 'a', price: 10, qty: 2 }], delivery: { lat: 12.9, lng: 77.6 } }).drop).toEqual({ lat: 12.9, lng: 77.6 });
    expect(normalizeCreateOrder({ restaurantId: rid, items: [{ name: 'a', unit_price: '10.50', quantity: 1 }], dropoff: { latitude: 12.9, longitude: 77.6 } }).items[0]!.price).toBe(10.5);
    expect(normalizeCreateOrder({ restaurant_id: rid, items: [], lat: 12.9, lng: 77.6, total: 99 }).client_total).toBe(99);
  });
  it('rejects bad input precisely', () => {
    expect(() => normalizeCreateOrder({ items: [] })).toThrow(/restaurant_id/);
    expect(() => normalizeCreateOrder({ restaurant_id: rid, items: [{ price: -1, qty: 1 }] })).toThrow();
    expect(() => normalizeCreateOrder({ restaurant_id: rid, items: [{ price: 1.234, qty: 1 }] })).toThrow(/2 decimal/);
    expect(() => normalizeCreateOrder({ restaurant_id: rid, items: [{ price: 1, qty: 0 }] })).toThrow();
    expect(() => normalizeCreateOrder({ restaurant_id: rid, items: Array(51).fill({ price: 1, qty: 1 }) })).toThrow(/50/);
    expect(() => normalizeCreateOrder({ restaurant_id: rid, items: [], delivery: { lat: 200, lng: 0 } })).toThrow();
    expect(() => normalizeCreateOrder([1, 2])).toThrow();
  });
  it('ignores mass-assignment fields', () => {
    const n = normalizeCreateOrder({ restaurant_id: rid, items: [{ price: 1, qty: 1 }], status: 'DELIVERED', rider_id: 'x', payment_status: 'PAID' } as any);
    expect(Object.keys(n)).not.toContain('status');
  });
  it('computes the total server-side and rejects a mismatching client total', () => {
    const n = normalizeCreateOrder({ restaurant_id: rid, items: [{ price: 19.99, qty: 3 }, { price: 0.01, qty: 1 }] });
    expect(priceOrder(n, null).total).toBe(59.98); // exact cents, no float drift
    const bad = normalizeCreateOrder({ restaurant_id: rid, items: [{ price: 10, qty: 1 }], total: 5 });
    expect(() => priceOrder(bad, null)).toThrow(/does not match/);
  });
  it('menu prices win over client prices', () => {
    const n = normalizeCreateOrder({ restaurant_id: rid, items: [{ menu_item_id: 'dosa', price: 1, qty: 2 }] });
    expect(priceOrder(n, { dosa: 120 }).total).toBe(240);
  });
  it('canonical JSON ignores key order', () => {
    expect(canonicalJson({ b: 1, a: [{ y: 2, x: 1 }] })).toBe(canonicalJson({ a: [{ x: 1, y: 2 }], b: 1 }));
  });
});

describe('ETA', () => {
  const base: TrackSnapshot = { status: 'PICKED_UP', pickup: { lat: 12.97, lng: 77.59 }, drop: { lat: 12.99, lng: 77.61 }, prep_seconds: 600, rider_id: 'r' };
  it('falls monotonically as the rider approaches the customer', () => {
    let prev = Infinity;
    for (let f = 0; f <= 1; f += 0.1) {
      const rider = { lat: 12.97 + 0.02 * f, lng: 77.59 + 0.02 * f, speed_kmh: 20 };
      const e = computeEta(base, rider);
      expect(e.eta_seconds).toBeLessThanOrEqual(prev);
      prev = e.eta_seconds;
    }
    expect(prev).toBeLessThanOrEqual(90); // at the door: about the handover time
  });
  it('is sane: positive, bounded, ignores teleport speeds', () => {
    const e = computeEta(base, { lat: 12.97, lng: 77.59, speed_kmh: 900 });
    expect(e.eta_seconds).toBeGreaterThan(60);
    expect(e.eta_seconds).toBeLessThan(3 * 3600);
    expect(computeEta({ ...base, status: 'DELIVERED' }, null).eta_seconds).toBe(0);
  });
  it('includes the first drop when this order is the second of a batch', () => {
    const rider = { lat: 12.97, lng: 77.59, speed_kmh: 20 };
    const solo = computeEta(base, rider).eta_seconds;
    const batched = computeEta({ ...base, batch_first_drop: { lat: 12.96, lng: 77.62 } }, rider).eta_seconds;
    expect(batched).toBeGreaterThan(solo);
  });
  it('before pickup = max(travel to restaurant, prep left) + delivery leg', () => {
    const t: TrackSnapshot = { ...base, status: 'READY', ready_at: Date.now() };
    const far = computeEta(t, { lat: 12.9, lng: 77.5, speed_kmh: 20 });
    const near = computeEta(t, { lat: 12.97, lng: 77.59, speed_kmh: 20 });
    expect(far.eta_seconds).toBeGreaterThan(near.eta_seconds);
    expect(near.phase).toBe('TO_RESTAURANT');
  });
});

describe('batching planner', () => {
  const rider = { lat: 12.97, lng: 77.59 };
  it('accepts an on-the-way second order', () => {
    const p = planBatch(rider, { status: 'READY', pickup: { lat: 12.971, lng: 77.591 }, drop: { lat: 12.99, lng: 77.61 } }, { pickup: { lat: 12.9712, lng: 77.5912 }, drop: { lat: 12.991, lng: 77.611 } }, 20, NORMAL_LIMITS);
    expect(p.feasible).toBe(true);
    expect(p.existingDelayS).toBeLessThan(8 * 60);
  });
  it('rejects a second order in the opposite direction', () => {
    const p = planBatch(rider, { status: 'PICKED_UP', pickup: rider, drop: { lat: 13.02, lng: 77.64 } }, { pickup: { lat: 12.95, lng: 77.57 }, drop: { lat: 12.9, lng: 77.52 } }, 20, NORMAL_LIMITS);
    expect(p.feasible).toBe(false);
  });
});

describe('AI answer verification', () => {
  it('catches invented statuses, but not negations', () => {
    expect(findContradictions('Good news, your order has been delivered!', 'PICKED_UP')).not.toHaveLength(0);
    expect(findContradictions('Your order is out for delivery.', 'ACCEPTED')).not.toHaveLength(0);
    expect(findContradictions('Your order has not been picked up yet.', 'READY')).toHaveLength(0);
    expect(findContradictions('It has been picked up and is on its way to you.', 'PICKED_UP')).toHaveLength(0);
  });
  it('checks claimed status, ETA minutes and reason codes against tool facts', () => {
    const facts = { order: { status: 'PICKED_UP' }, tracking: { eta_minutes: 7 }, delay: { reasons: [{ code: 'PREP_DELAY' }], late_by_seconds: 0 } } as any;
    expect(verifyAnswer({ answer: 'About 7 minutes away.', claims: { status: 'PICKED_UP', eta_minutes: 7, reason_codes: ['PREP_DELAY'] } }, facts).ok).toBe(true);
    expect(verifyAnswer({ answer: 'About 25 minutes away.', claims: {} }, facts).ok).toBe(false);
    expect(verifyAnswer({ answer: 'It is coming.', claims: { status: 'DELIVERED' } }, facts).ok).toBe(false);
    expect(verifyAnswer({ answer: 'Traffic.', claims: { reason_codes: ['TRAFFIC'] } }, facts).ok).toBe(false);
  });
  it('accepts any minute figure that exists in the data (ETA, lateness, minutes lost) and nothing else', () => {
    const facts = { order: { status: 'READY' }, tracking: { eta_minutes: 8 }, delay: { late_by_seconds: 800, reasons: [{ code: 'NO_RIDERS_NEARBY', minutes_lost: 5 }] } } as any;
    expect(verifyAnswer({ answer: 'About 13 minutes behind; no rider was free for 5 minutes. Arriving in about 8 minutes.', claims: {} }, facts).ok).toBe(true);
    expect(verifyAnswer({ answer: 'It will be there in 40 minutes.', claims: {} }, facts).ok).toBe(false);
  });

  it('template answers never contradict the status they are built from', () => {
    for (const status of ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) {
      const a = templateAnswer('WHERE_IS_MY_ORDER', { order: { status, payment_status: 'PAID', rider_assigned: true }, tracking: { eta_minutes: 5 }, delay: { is_late: true, late_by_seconds: 300, reasons: [{ code: 'PREP_DELAY' }] } } as any);
      expect(findContradictions(a, status), `${status}: ${a}`).toHaveLength(0);
    }
  });
  it('classifies intents', () => {
    expect(classifyIntent('where is my order?')).toBe('WHERE_IS_MY_ORDER');
    expect(classifyIntent('why is it so late')).toBe('WHY_LATE');
  });
});

describe('JWT', () => {
  const t = signToken({ sub: 's', role: 'customer', uid: 'u' });
  it('verifies a good token', () => expect(verifyToken(t).sub).toBe('s'));
  it('rejects alg none, tampered payloads and bad signatures', () => {
    const [, p] = t.split('.');
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    expect(() => verifyToken(none)).toThrow();
    const escalated = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), role: 'admin' })).toString('base64url');
    expect(() => verifyToken(`${t.split('.')[0]}.${escalated}.${t.split('.')[2]}`)).toThrow(/signature/);
    expect(() => verifyToken('a.b')).toThrow();
  });
  it('rejects expired tokens', () => {
    const exp = signToken({ sub: 's', role: 'customer', uid: 'u' }, -10);
    expect(() => verifyToken(exp)).toThrow(/expired/);
  });
});

describe('ping timestamps', () => {
  it('accepts seconds, ms and ISO; clamps the future', () => {
    const n = Date.now();
    expect(parseTs(Math.floor(n / 1000), n)).toBe(Math.floor(n / 1000) * 1000);
    expect(parseTs(n - 5, n)).toBe(n - 5);
    expect(parseTs(new Date(n - 1000).toISOString(), n)).toBe(n - 1000);
    expect(parseTs(n + 60_000, n)).toBe(n);
    expect(() => parseTs('yesterday', n)).toThrow();
  });
});
