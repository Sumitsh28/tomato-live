import { pool } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { config } from '../../config/index.ts';
import { neighbourZones, zoneKey, type LatLng } from '../../common/geo.ts';

export type ZoneStat = { zone: string; demand: number; supply: number; factor: number; level: 'normal' | 'busy' | 'surge'; center: LatLng };

export function surgeLevel(f: number): ZoneStat['level'] {
  return f >= 2 ? 'surge' : f >= 1.2 ? 'busy' : 'normal';
}

/**
 * Every ~10 s: demand = READY orders with no rider (by pickup zone), supply =
 * online riders with free capacity (by current zone). Factor uses the 3x3
 * neighbourhood so a zone border doesn't flip the result. Smoothed with the
 * previous value (EWMA) so one burst doesn't swing assignment rules.
 */
export async function computeSurge(): Promise<ZoneStat[]> {
  const demandRows = await pool.query(`SELECT pickup_lat AS lat, pickup_lng AS lng FROM orders WHERE status = 'READY' AND rider_id IS NULL`);
  const freeRows = await pool.query(`SELECT id FROM riders WHERE status = 'ONLINE' AND active_orders < capacity`);
  const freeIds = freeRows.rows.map((r) => r.id as string);
  const positions = freeIds.length ? ((await redis.geopos(K.geoOnline, ...freeIds)) as ([string, string] | null)[]) : [];

  const demand = new Map<string, number>();
  const supply = new Map<string, number>();
  const centers = new Map<string, LatLng>();
  for (const r of demandRows.rows) {
    const z = zoneKey(r);
    demand.set(z, (demand.get(z) ?? 0) + 1);
    centers.set(z, { lat: r.lat, lng: r.lng });
  }
  for (const pos of positions) {
    if (!pos) continue;
    const p = { lng: Number(pos[0]), lat: Number(pos[1]) };
    const z = zoneKey(p);
    supply.set(z, (supply.get(z) ?? 0) + 1);
    if (!centers.has(z)) centers.set(z, p);
  }

  const prevRaw = await redis.hgetall(K.surgeZones);
  const out: ZoneStat[] = [];
  const write: Record<string, string> = {};
  for (const [z, center] of centers) {
    let d = 0;
    let s = 0;
    for (const n of neighbourZones(center)) {
      d += demand.get(n) ?? 0;
      s += supply.get(n) ?? 0;
    }
    const raw = d === 0 ? 1 : d / Math.max(1, s);
    const prev = prevRaw[z] ? Number(JSON.parse(prevRaw[z]).factor) : raw;
    const factor = Math.round((0.5 * prev + 0.5 * Math.max(1, Math.min(raw, 5))) * 100) / 100;
    const st: ZoneStat = { zone: z, demand: demand.get(z) ?? 0, supply: supply.get(z) ?? 0, factor, level: surgeLevel(factor), center };
    out.push(st);
    write[z] = JSON.stringify(st);
  }
  const pipe = redis.multi().del(K.surgeZones);
  if (Object.keys(write).length) pipe.hset(K.surgeZones, write);
  pipe.expire(K.surgeZones, 120);
  await pipe.exec();
  return out.sort((a, b) => b.factor - a.factor);
}

export async function surgeFactorAt(p: LatLng): Promise<number> {
  if (!config.featureSurge) return 1;
  const raw = await redis.hget(K.surgeZones, zoneKey(p));
  if (!raw) return 1;
  try {
    return Number(JSON.parse(raw).factor) || 1;
  } catch {
    return 1;
  }
}

/** Rider incentive shown on the offer: 1.0 normal, up to 1.5 in heavy surge. */
export function riderMultiplier(f: number): number {
  return Math.round(Math.min(1.5, 1 + Math.max(0, f - 1.2) * 0.25) * 100) / 100;
}

export async function listSurge(): Promise<ZoneStat[]> {
  const raw = await redis.hgetall(K.surgeZones);
  return Object.values(raw)
    .map((v) => JSON.parse(v) as ZoneStat)
    .sort((a, b) => b.factor - a.factor);
}
