import type { Principal } from '../../common/auth.ts';
import { AppError, E } from '../../common/errors.ts';
import { config } from '../../config/index.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof STATUSES)[number];
export const TERMINAL: OrderStatus[] = ['DELIVERED', 'CANCELLED'];

/** The only legal edges. Anything else is rejected with ILLEGAL_TRANSITION. */
export const EDGES: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

export type OrderForRules = {
  status: OrderStatus;
  payment_status: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  accepted_at: Date | null;
};

export function normalizeStatus(raw: unknown): OrderStatus {
  const s = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[\s-]+/g, '_') : '';
  const alias: Record<string, OrderStatus> = { PICKEDUP: 'PICKED_UP', CANCELED: 'CANCELLED', PICKED: 'PICKED_UP' };
  const v = (alias[s] ?? s) as OrderStatus;
  if (!STATUSES.includes(v)) throw E.validation(`status must be one of ${STATUSES.join(', ')}`, { field: 'status', allowed: STATUSES });
  return v;
}

/**
 * Decide whether `actor` may move `order` to `to`. Pure function: no I/O, so
 * the whole (from, to, role) matrix is unit tested exhaustively.
 */
export function checkTransition(order: OrderForRules, to: OrderStatus, actor: Principal, nowMs = Date.now()): void {
  const from = order.status;
  if (!EDGES[from].includes(to)) {
    throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move order from ${from} to ${to}`, { from, to, allowed: EDGES[from] });
  }

  const isAdmin = actor.role === 'admin';
  const isOwnerRestaurant = actor.role === 'restaurant' && actor.sub === order.restaurant_id;
  const isOwnerCustomer = actor.role === 'customer' && actor.sub === order.customer_id;
  const isAssignedRider = actor.role === 'rider' && order.rider_id !== null && actor.sub === order.rider_id;
  const deny = (why: string) => {
    throw new AppError(403, 'FORBIDDEN', why, { from, to, role: actor.role });
  };

  switch (to) {
    case 'ACCEPTED':
      if (!isAdmin && !isOwnerRestaurant) deny('Only the restaurant that owns this order can accept it');
      if (order.payment_status !== 'PAID') {
        throw new AppError(409, 'PAYMENT_REQUIRED_FIRST', 'The order can only be accepted after payment succeeds', { payment_status: order.payment_status });
      }
      return;
    case 'READY':
      if (!isAdmin && !isOwnerRestaurant) deny('Only the restaurant that owns this order can mark it ready');
      return;
    case 'PICKED_UP':
      if (isAdmin) {
        if (!order.rider_id) throw new AppError(409, 'NO_RIDER_ASSIGNED', 'The order has no rider yet');
        return;
      }
      if (config.allowRestaurantPickup && isOwnerRestaurant && order.rider_id) return;
      if (actor.role === 'rider' && !isAssignedRider) deny('Only the rider assigned to this order can pick it up');
      if (!isAssignedRider) deny('Only the assigned rider can mark the order picked up');
      return;
    case 'DELIVERED':
      if (!isAdmin && !isAssignedRider) deny('Only the assigned rider can mark the order delivered');
      return;
    case 'CANCELLED': {
      if (isAdmin) return;
      if (from === 'PICKED_UP') deny('Only ops can cancel an order that has been picked up');
      if (isOwnerRestaurant) return; // restaurant may reject/cancel before pickup
      if (isOwnerCustomer) {
        if (from === 'PLACED') return;
        if (from === 'ACCEPTED' && order.accepted_at && nowMs - new Date(order.accepted_at).getTime() <= config.customerCancelWindowSeconds * 1000) return;
        throw new AppError(409, 'CANCEL_WINDOW_CLOSED', 'The restaurant has started preparing this order; contact support to cancel', { from });
      }
      deny('You cannot cancel this order');
    }
  }
}
