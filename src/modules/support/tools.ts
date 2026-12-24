import { pool } from '../../infra/db.ts';
import type { Principal } from '../../common/auth.ts';
import { isUuid } from '../../common/errors.ts';
import { loadOrder, liveEta, type OrderRow } from '../orders/service.ts';
import { readRiderLoc } from '../tracking/eta.ts';
import { classifyDelay } from './delay.ts';

/**
 * Tools the support model may call. Each runs WITH THE CALLER'S IDENTITY:
 * an order the caller can't see is reported as not found, so pasting someone
 * else's order id leaks nothing. Tools are read-only.
 */
function canSee(o: OrderRow, p: Principal) {
  return p.role === 'admin' || (p.role === 'customer' && o.customer_id === p.sub) || (p.role === 'restaurant' && o.restaurant_id === p.sub) || (p.role === 'rider' && o.rider_id === p.sub);
}

async function visibleOrder(p: Principal, id: unknown): Promise<OrderRow | null> {
  if (!isUuid(id)) return null;
  try {
    const o = await loadOrder(id.toLowerCase());
    return canSee(o, p) ? o : null;
  } catch {
    return null;
  }
}

export const TOOL_SPECS = [
  {
    type: 'function' as const,
    function: {
      name: 'list_my_active_orders',
      description: "List the caller's open (not delivered, not cancelled) orders, newest first. Use when no order id is given.",
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_order',
      description: 'Get an order: status, payment status, key timestamps and the promised delivery time.',
      parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_tracking',
      description: "Rider position freshness, delivery phase, live ETA in seconds and distance for an order.",
      parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_delay_analysis',
      description: 'Whether the order is late, by how much, and the classified reasons with evidence. The only source for "why is it late".',
      parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
    },
  },
];

export type ToolResult = Record<string, unknown>;

export async function runTool(name: string, args: Record<string, unknown>, p: Principal): Promise<ToolResult> {
  switch (name) {
    case 'list_my_active_orders': {
      const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[p.role];
      const r = await pool.query(
        `SELECT id, status, created_at, total FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ${col ? `AND ${col} = $1` : ''} ORDER BY created_at DESC LIMIT 5`,
        col ? [p.sub] : [],
      );
      return { orders: r.rows.map((x) => ({ order_id: x.id, status: x.status, placed_at: x.created_at, total: Number(x.total) })) };
    }
    case 'get_order': {
      const o = await visibleOrder(p, args.order_id);
      if (!o) return { error: 'ORDER_NOT_FOUND', message: 'No such order on this account' };
      return {
        order_id: o.id,
        status: o.status,
        payment_status: o.payment_status,
        placed_at: o.created_at,
        accepted_at: o.accepted_at,
        ready_at: o.ready_at,
        rider_assigned: Boolean(o.rider_id),
        assigned_at: o.assigned_at,
        picked_up_at: o.picked_up_at,
        delivered_at: o.delivered_at,
        cancelled_at: o.cancelled_at,
        cancel_reason: o.cancel_reason,
        promised_at: o.promised_at,
        total: Number(o.total),
      };
    }
    case 'get_tracking': {
      const o = await visibleOrder(p, args.order_id);
      if (!o) return { error: 'ORDER_NOT_FOUND', message: 'No such order on this account' };
      const eta = await liveEta(o);
      const loc = o.rider_id ? await readRiderLoc(o.rider_id) : null;
      return {
        order_id: o.id,
        status: o.status,
        phase: eta.phase,
        eta_seconds: eta.eta_seconds,
        eta_minutes: Math.round(eta.eta_seconds / 60),
        eta_at: eta.eta_at,
        distance_m: eta.distance_m,
        rider_location_age_seconds: loc ? Math.round(loc.age_s) : null,
      };
    }
    case 'get_delay_analysis': {
      const o = await visibleOrder(p, args.order_id);
      if (!o) return { error: 'ORDER_NOT_FOUND', message: 'No such order on this account' };
      const d = await classifyDelay(o.id, false);
      return d ? { ...d, evidence: undefined } : { error: 'UNAVAILABLE' };
    }
    default:
      return { error: 'UNKNOWN_TOOL' };
  }
}
