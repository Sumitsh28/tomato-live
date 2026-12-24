import { E, isUuid } from '../../common/errors.ts';
import { isValidLatLng } from '../../common/geo.ts';

export type NormalizedItem = { name: string; price: number; qty: number; menu_item_id?: string };
export type NormalizedOrder = {
  restaurant_id: string;
  items: NormalizedItem[];
  drop: { lat: number; lng: number } | null;
  client_total: number | null;
  currency: string;
  notes: string | null;
};

const MAX_ITEMS = 50;
const MAX_QTY = 99;
const MAX_PRICE = 100_000;

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
}

function money(v: unknown, field: string): number {
  const n = toNum(v);
  if (n === null) throw E.validation(`${field} must be a number`, { field });
  if (n < 0 || n > MAX_PRICE) throw E.validation(`${field} must be between 0 and ${MAX_PRICE}`, { field });
  if (Math.round(n * 100) !== Math.round(n * 100 * 1e6) / 1e6) throw E.validation(`${field} can have at most 2 decimal places`, { field });
  return Math.round(n * 100) / 100;
}

function pickLatLng(o: any): { lat: number; lng: number } | null {
  if (!o || typeof o !== 'object') return null;
  const lat = toNum(o.lat ?? o.latitude);
  const lng = toNum(o.lng ?? o.lon ?? o.long ?? o.longitude);
  if (lat === null && lng === null) return null;
  if (lat === null || lng === null || !isValidLatLng(lat, lng)) throw E.validation('Delivery location must have valid lat and lng', { field: 'delivery' });
  return { lat, lng };
}

/**
 * The brief does not define the create-order body, so accept the common shapes
 * and normalise them. Output is always the same strict shape. Fields like
 * status, rider_id or payment_status are never read (no mass assignment).
 */
export function normalizeCreateOrder(body: unknown): NormalizedOrder {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw E.validation('Body must be a JSON object');
  const b = body as Record<string, any>;

  const restaurantId = b.restaurant_id ?? b.restaurantId ?? b.restaurant?.id;
  if (!isUuid(restaurantId)) throw E.validation('restaurant_id is required and must be a valid id', { field: 'restaurant_id' });

  const rawItems = b.items ?? b.line_items ?? b.lineItems ?? [];
  if (!Array.isArray(rawItems)) throw E.validation('items must be an array', { field: 'items' });
  if (rawItems.length > MAX_ITEMS) throw E.validation(`At most ${MAX_ITEMS} items per order`, { field: 'items' });

  const items: NormalizedItem[] = rawItems.map((it: any, i: number) => {
    if (!it || typeof it !== 'object') throw E.validation(`items[${i}] must be an object`, { field: `items[${i}]` });
    const qtyRaw = toNum(it.qty ?? it.quantity ?? it.count ?? 1);
    if (qtyRaw === null || !Number.isInteger(qtyRaw) || qtyRaw < 1 || qtyRaw > MAX_QTY) {
      throw E.validation(`items[${i}].qty must be an integer between 1 and ${MAX_QTY}`, { field: `items[${i}].qty` });
    }
    const priceRaw = it.price ?? it.unit_price ?? it.unitPrice ?? it.amount;
    const name = String(it.name ?? it.title ?? it.menu_item_id ?? it.id ?? `item-${i + 1}`).slice(0, 200);
    const menuId = it.menu_item_id ?? it.menuItemId ?? it.item_id ?? it.id;
    return {
      name,
      qty: qtyRaw,
      price: priceRaw === undefined ? NaN : money(priceRaw, `items[${i}].price`),
      ...(menuId !== undefined ? { menu_item_id: String(menuId).slice(0, 100) } : {}),
    };
  });

  const drop =
    pickLatLng(b.delivery) ??
    pickLatLng(b.delivery_location) ??
    pickLatLng(b.deliveryLocation) ??
    pickLatLng(b.dropoff) ??
    pickLatLng(b.drop) ??
    pickLatLng(b.drop_location) ??
    pickLatLng(b.address) ??
    pickLatLng(b.delivery_address) ??
    pickLatLng(b.location) ??
    pickLatLng(b.customer_location) ??
    pickLatLng(b);

  const totalRaw = b.total ?? b.amount ?? b.total_amount;
  const client_total = totalRaw === undefined || totalRaw === null ? null : money(totalRaw, 'total');

  const currency = typeof b.currency === 'string' && /^[A-Za-z]{3}$/.test(b.currency) ? b.currency.toUpperCase() : 'INR';
  const notes = typeof b.notes === 'string' ? b.notes.slice(0, 500) : null;

  return { restaurant_id: restaurantId.toLowerCase(), items, drop, client_total, currency, notes };
}

/** Server-side total. Menu prices win over client prices when the restaurant has a menu. */
export function priceOrder(n: NormalizedOrder, menu: Record<string, number> | null): { items: NormalizedItem[]; total: number } {
  const items = n.items.map((it) => {
    const menuPrice = menu && it.menu_item_id ? menu[it.menu_item_id] : undefined;
    if (menuPrice !== undefined) return { ...it, price: menuPrice };
    if (menu && it.menu_item_id && Number.isNaN(it.price)) throw E.validation(`Unknown menu item ${it.menu_item_id}`, { field: 'items' });
    return it;
  });
  const priced = items.filter((i) => !Number.isNaN(i.price));
  if (priced.length !== items.length) {
    if (items.length === 0 || priced.length === 0) {
      // No prices given at all: accept a client total (for clients that only send a total).
      if (n.client_total === null) throw E.validation('Each item needs a price, or provide a total', { field: 'items' });
      return { items: items.map((i) => ({ ...i, price: Number.isNaN(i.price) ? 0 : i.price })), total: n.client_total };
    }
    throw E.validation('Every item needs a price', { field: 'items' });
  }
  if (items.length === 0) {
    if (n.client_total === null) throw E.validation('An order needs at least one item or a total', { field: 'items' });
    return { items, total: n.client_total };
  }
  const total = Math.round(items.reduce((s, i) => s + i.price * 100 * i.qty, 0)) / 100;
  if (n.client_total !== null && Math.abs(n.client_total - total) > 0.005) {
    throw E.validation(`total ${n.client_total} does not match the sum of items ${total}`, { field: 'total', computed_total: total });
  }
  return { items, total };
}
