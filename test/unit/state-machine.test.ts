import { describe, it, expect } from 'vitest';
import { checkTransition, EDGES, STATUSES, normalizeStatus, type OrderStatus } from '../../src/modules/orders/stateMachine.ts';
import type { Principal, Role } from '../../src/common/auth.ts';

const ids = { customer: 'c1', restaurant: 'r1', rider: 'd1' };
const actor = (role: Role, sub?: string): Principal => ({ role, sub: sub ?? (role === 'admin' ? 'a' : ids[role as keyof typeof ids]), uid: 'u', tv: 0 });
const order = (status: OrderStatus, over: Partial<Record<string, unknown>> = {}) => ({
  status,
  payment_status: 'PAID',
  customer_id: ids.customer,
  restaurant_id: ids.restaurant,
  rider_id: status === 'READY' || status === 'PICKED_UP' || status === 'DELIVERED' ? ids.rider : null,
  accepted_at: new Date(),
  ...over,
}) as any;

function outcome(fn: () => void): string {
  try {
    fn();
    return 'ok';
  } catch (e: any) {
    return e.code;
  }
}

describe('order state machine', () => {
  it('rejects every edge not in the transition table, for every role', () => {
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        if (EDGES[from].includes(to)) continue;
        for (const role of ['customer', 'restaurant', 'rider', 'admin'] as Role[]) {
          expect(outcome(() => checkTransition(order(from), to, actor(role))), `${from}->${to} as ${role}`).toBe('ILLEGAL_TRANSITION');
        }
      }
    }
  });

  it('terminal states have no exits', () => {
    expect(EDGES.DELIVERED).toEqual([]);
    expect(EDGES.CANCELLED).toEqual([]);
  });

  // Exhaustive (legal edge x role) expectations.
  const expected: Record<string, Record<Role, string>> = {
    'PLACED->ACCEPTED': { customer: 'FORBIDDEN', restaurant: 'ok', rider: 'FORBIDDEN', admin: 'ok' },
    'ACCEPTED->READY': { customer: 'FORBIDDEN', restaurant: 'ok', rider: 'FORBIDDEN', admin: 'ok' },
    'READY->PICKED_UP': { customer: 'FORBIDDEN', restaurant: 'FORBIDDEN', rider: 'ok', admin: 'ok' },
    'PICKED_UP->DELIVERED': { customer: 'FORBIDDEN', restaurant: 'FORBIDDEN', rider: 'ok', admin: 'ok' },
    'PLACED->CANCELLED': { customer: 'ok', restaurant: 'ok', rider: 'FORBIDDEN', admin: 'ok' },
    'ACCEPTED->CANCELLED': { customer: 'ok', restaurant: 'ok', rider: 'FORBIDDEN', admin: 'ok' },
    'READY->CANCELLED': { customer: 'CANCEL_WINDOW_CLOSED', restaurant: 'ok', rider: 'FORBIDDEN', admin: 'ok' },
    'PICKED_UP->CANCELLED': { customer: 'FORBIDDEN', restaurant: 'FORBIDDEN', rider: 'FORBIDDEN', admin: 'ok' },
  };
  for (const [edge, byRole] of Object.entries(expected)) {
    for (const [role, want] of Object.entries(byRole)) {
      it(`${edge} as ${role} -> ${want}`, () => {
        const [from, to] = edge.split('->') as [OrderStatus, OrderStatus];
        expect(outcome(() => checkTransition(order(from), to, actor(role as Role)))).toBe(want);
      });
    }
  }

  it('restaurant cannot accept before payment', () => {
    expect(outcome(() => checkTransition(order('PLACED', { payment_status: 'PENDING' }), 'ACCEPTED', actor('restaurant')))).toBe('PAYMENT_REQUIRED_FIRST');
    expect(outcome(() => checkTransition(order('PLACED', { payment_status: 'PENDING' }), 'ACCEPTED', actor('admin')))).toBe('PAYMENT_REQUIRED_FIRST');
  });

  it("a different restaurant/customer/rider can't act on someone else's order", () => {
    expect(outcome(() => checkTransition(order('ACCEPTED'), 'READY', actor('restaurant', 'r2')))).toBe('FORBIDDEN');
    expect(outcome(() => checkTransition(order('PLACED'), 'CANCELLED', actor('customer', 'c2')))).toBe('FORBIDDEN');
    expect(outcome(() => checkTransition(order('READY'), 'PICKED_UP', actor('rider', 'd2')))).toBe('FORBIDDEN');
  });

  it('customer cancel window after acceptance closes', () => {
    const old = order('ACCEPTED', { accepted_at: new Date(Date.now() - 10 * 60_000) });
    expect(outcome(() => checkTransition(old, 'CANCELLED', actor('customer')))).toBe('CANCEL_WINDOW_CLOSED');
  });

  it('normalizes status input', () => {
    expect(normalizeStatus('picked_up')).toBe('PICKED_UP');
    expect(normalizeStatus(' Picked-Up ')).toBe('PICKED_UP');
    expect(normalizeStatus('canceled')).toBe('CANCELLED');
    expect(() => normalizeStatus('SHIPPED')).toThrow();
    expect(() => normalizeStatus(42)).toThrow();
  });

  it('random walks never reach an illegal state (property test)', () => {
    for (let run = 0; run < 2000; run++) {
      let s: OrderStatus = 'PLACED';
      for (let i = 0; i < 8; i++) {
        const to = STATUSES[Math.floor(Math.random() * STATUSES.length)]!;
        const role = (['customer', 'restaurant', 'rider', 'admin'] as Role[])[Math.floor(Math.random() * 4)]!;
        if (outcome(() => checkTransition(order(s), to, actor(role))) === 'ok') {
          expect(EDGES[s]).toContain(to);
          s = to;
        }
      }
    }
  });
});
