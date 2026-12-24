import { haversine, type LatLng } from '../../common/geo.ts';
import { redis, K } from '../../infra/redis.ts';

/** Road distance is longer than the straight line; 1.35 is a typical urban circuity factor. */
export const ROAD_FACTOR = 1.35;
export const PICKUP_HANDOVER_S = 120;
export const DROP_HANDOVER_S = 60;
const MIN_KMH = 10;
const MAX_KMH = 35;

/** Typical city speed by hour of day (km/h): slower at lunch and dinner peaks. */
export function zoneSpeedKmh(date = new Date()): number {
  const h = (date.getUTCHours() + 5.5) % 24; // city local time (IST); override with real data later
  if ((h >= 12 && h < 14) || (h >= 19 && h < 22)) return 16;
  if (h >= 8 && h < 11) return 20;
  if (h >= 23 || h < 6) return 28;
  return 22;
}

export function blendedSpeedKmh(riderKmh: number | null | undefined, now = new Date()): number {
  const zone = zoneSpeedKmh(now);
  const r = riderKmh && Number.isFinite(riderKmh) && riderKmh > 2 ? riderKmh : zone;
  return Math.min(MAX_KMH, Math.max(MIN_KMH, 0.5 * r + 0.5 * zone));
}

export function travelSeconds(a: LatLng, b: LatLng, kmh: number): number {
  return (haversine(a, b) * ROAD_FACTOR) / ((kmh * 1000) / 3600);
}

export type TrackSnapshot = {
  status: string;
  pickup: LatLng;
  drop: LatLng;
  prep_seconds: number;
  accepted_at?: number | null; // epoch ms
  ready_at?: number | null;
  rider_id?: string | null;
  batch_first_drop?: LatLng | null; // set when this order is the second drop of a batch
  dispatch_wait_s?: number; // expected wait for a rider (surge aware)
};

export type Eta = {
  eta_seconds: number;
  eta_at: string;
  phase: 'PREPARING' | 'FINDING_RIDER' | 'TO_RESTAURANT' | 'TO_CUSTOMER' | 'DELIVERED' | 'CANCELLED';
  distance_m: number | null;
  confidence: 'high' | 'medium' | 'low';
};

/**
 * Phase-aware ETA (pure function, unit tested):
 *  - before a rider: prep left + expected dispatch wait + restaurant->customer
 *  - rider heading to restaurant: max(travel, prep left) + handover + restaurant->customer
 *  - picked up: rider->(first drop if batched)->customer + handover
 */
export function computeEta(t: TrackSnapshot, rider: { lat: number; lng: number; speed_kmh?: number | null; age_s?: number } | null, nowMs = Date.now()): Eta {
  const now = new Date(nowMs);
  const kmh = blendedSpeedKmh(rider?.speed_kmh, now);
  const mk = (sec: number, phase: Eta['phase'], dist: number | null, conf: Eta['confidence']): Eta => {
    const s = Math.max(0, Math.round(sec));
    return { eta_seconds: s, eta_at: new Date(nowMs + s * 1000).toISOString(), phase, distance_m: dist === null ? null : Math.round(dist), confidence: conf };
  };
  if (t.status === 'DELIVERED') return mk(0, 'DELIVERED', 0, 'high');
  if (t.status === 'CANCELLED') return mk(0, 'CANCELLED', null, 'high');

  const restToCust = travelSeconds(t.pickup, t.drop, kmh);
  const prepStart = t.accepted_at ?? nowMs;
  const prepLeft = t.status === 'PLACED' ? t.prep_seconds : t.ready_at ? 0 : Math.max(0, t.prep_seconds - (nowMs - prepStart) / 1000);
  const conf: Eta['confidence'] = !rider ? 'medium' : (rider.age_s ?? 0) > 30 ? 'low' : 'high';

  if (t.status === 'PICKED_UP' && rider) {
    let sec: number;
    let dist: number;
    if (t.batch_first_drop) {
      sec = travelSeconds(rider, t.batch_first_drop, kmh) + DROP_HANDOVER_S + travelSeconds(t.batch_first_drop, t.drop, kmh);
      dist = haversine(rider, t.batch_first_drop) + haversine(t.batch_first_drop, t.drop);
    } else {
      sec = travelSeconds(rider, t.drop, kmh);
      dist = haversine(rider, t.drop);
    }
    return mk(sec + DROP_HANDOVER_S, 'TO_CUSTOMER', dist, conf);
  }
  if (t.rider_id && rider && (t.status === 'READY' || t.status === 'ACCEPTED')) {
    const toRest = travelSeconds(rider, t.pickup, kmh);
    return mk(Math.max(toRest, prepLeft) + PICKUP_HANDOVER_S + restToCust + DROP_HANDOVER_S, 'TO_RESTAURANT', haversine(rider, t.pickup), conf);
  }
  const wait = t.dispatch_wait_s ?? 90;
  const phase: Eta['phase'] = t.status === 'READY' ? 'FINDING_RIDER' : 'PREPARING';
  return mk(prepLeft + wait + PICKUP_HANDOVER_S + restToCust + DROP_HANDOVER_S, phase, null, 'medium');
}

/**
 * Smoothing: move the shown arrival time 60% toward the new estimate, so the
 * number customers see doesn't jitter on every ping. Big changes (> 5 min)
 * jump straight to the new value: hiding a real change is worse than jitter.
 */
export async function smoothEta(orderId: string, eta: Eta): Promise<Eta> {
  if (eta.phase === 'DELIVERED' || eta.phase === 'CANCELLED') {
    await redis.del(K.orderEta(orderId));
    return eta;
  }
  const now = Date.now();
  const newAt = now + eta.eta_seconds * 1000;
  const prevRaw = await redis.get(K.orderEta(orderId));
  let shownAt = newAt;
  if (prevRaw) {
    const [prevAt, prevPhase] = prevRaw.split('|');
    const p = Number(prevAt);
    if (prevPhase === eta.phase && Number.isFinite(p) && Math.abs(newAt - p) < 5 * 60_000) shownAt = p + 0.6 * (newAt - p);
  }
  await redis.set(K.orderEta(orderId), `${Math.round(shownAt)}|${eta.phase}`, 'EX', 6 * 3600);
  const secs = Math.max(0, Math.round((shownAt - now) / 1000));
  return { ...eta, eta_seconds: secs, eta_at: new Date(now + secs * 1000).toISOString() };
}

/** Cache what the ping hot path needs to compute an ETA without touching Postgres. */
export async function writeTrackSnapshot(o: {
  id: string;
  status: string;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  prep_seconds: number;
  accepted_at?: Date | null;
  ready_at?: Date | null;
  rider_id?: string | null;
}, extra: { batch_first_drop?: LatLng | null } = {}) {
  const snap: TrackSnapshot = {
    status: o.status,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    prep_seconds: o.prep_seconds,
    accepted_at: o.accepted_at ? new Date(o.accepted_at).getTime() : null,
    ready_at: o.ready_at ? new Date(o.ready_at).getTime() : null,
    rider_id: o.rider_id ?? null,
    batch_first_drop: extra.batch_first_drop ?? null,
  };
  await redis.set(K.orderTrack(o.id), JSON.stringify(snap), 'EX', 12 * 3600);
  return snap;
}

export async function readTrackSnapshot(orderId: string): Promise<TrackSnapshot | null> {
  const raw = await redis.get(K.orderTrack(orderId));
  return raw ? (JSON.parse(raw) as TrackSnapshot) : null;
}

export async function readRiderLoc(riderId: string): Promise<{ lat: number; lng: number; speed_kmh: number | null; heading: number | null; ts: number; age_s: number } | null> {
  const h = await redis.hgetall(K.riderLoc(riderId));
  if (!h || !h.lat) return null;
  const ts = Number(h.ts);
  return { lat: Number(h.lat), lng: Number(h.lng), speed_kmh: h.speed ? Number(h.speed) : null, heading: h.heading ? Number(h.heading) : null, ts, age_s: Math.max(0, (Date.now() - ts) / 1000) };
}
