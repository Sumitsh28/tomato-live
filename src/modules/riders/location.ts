import { redis, K } from '../../infra/redis.ts';
import { pool } from '../../infra/db.ts';
import { pingsCounter } from '../../infra/metrics.ts';
import { logger } from '../../infra/logger.ts';
import { E } from '../../common/errors.ts';
import { publishOrderEvent } from '../tracking/events.ts';
import { computeEta, readTrackSnapshot, smoothEta } from '../tracking/eta.ts';
import { kickWaitingOrdersNear } from '../dispatch/kick.ts';

/**
 * One atomic script per ping (about a millisecond):
 *  - drop out-of-order pings (older ts than stored) but still count the rider alive
 *  - GPS jumps (implied speed > max) keep the old position but count alive
 *  - EWMA speed, GEOADD, location hash, last-seen score
 * Returns {status, wasOnline(0/1), speedKmh}
 */
const PING_LUA = `
local geo, lastseen, loc = KEYS[1], KEYS[2], KEYS[3]
local id = ARGV[1]
local lat, lng = tonumber(ARGV[2]), tonumber(ARGV[3])
local ts, now = tonumber(ARGV[4]), tonumber(ARGV[5])
local heading, maxKmh = ARGV[6], tonumber(ARGV[7])
local prev = redis.call('HMGET', loc, 'lat', 'lng', 'ts', 'speed')
local was = redis.call('ZSCORE', lastseen, id)
local wasOnline = 0
if was then wasOnline = 1 end
local speed = tonumber(prev[4]) or 0
local plat, plng, pts = tonumber(prev[1]), tonumber(prev[2]), tonumber(prev[3])

local function keepAlive(status)
  redis.call('ZADD', lastseen, now, id)
  if wasOnline == 0 and plat then redis.call('GEOADD', geo, plng, plat, id) end
  return {status, wasOnline, tostring(speed)}
end

if pts and pts >= ts then return keepAlive('stale') end

if plat then
  local r = 6371000
  local dlat = math.rad(lat - plat)
  local dlng = math.rad(lng - plng)
  local h = math.sin(dlat/2)^2 + math.cos(math.rad(plat)) * math.cos(math.rad(lat)) * math.sin(dlng/2)^2
  local dist = 2 * r * math.asin(math.min(1, math.sqrt(h)))
  local dt = (ts - pts) / 1000
  if dt > 0 then
    local kmh = dist / dt * 3.6
    if kmh > maxKmh and dist > 300 then return keepAlive('jump') end
    if dt <= 120 then speed = 0.7 * speed + 0.3 * kmh else speed = kmh end
  end
end

redis.call('GEOADD', geo, lng, lat, id)
redis.call('HSET', loc, 'lat', ARGV[2], 'lng', ARGV[3], 'ts', ts, 'speed', string.format('%.2f', speed), 'heading', heading)
redis.call('ZADD', lastseen, now, id)
return {'ok', wasOnline, tostring(speed)}
`;

const MAX_KMH = 150;

export type PingInput = { lat: number; lng: number; ts?: number | string; heading?: number; speed?: number; accuracy?: number };

export function parseTs(raw: unknown, now: number): number {
  if (raw === undefined || raw === null || raw === '') return now;
  let ms: number;
  if (typeof raw === 'number') ms = raw < 1e12 ? raw * 1000 : raw;
  else if (typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    ms = n < 1e12 ? n * 1000 : n;
  } else if (typeof raw === 'string') ms = Date.parse(raw);
  else throw E.validation('ts must be a unix time or ISO string', { field: 'ts' });
  if (!Number.isFinite(ms)) throw E.validation('ts is not a valid time', { field: 'ts' });
  // Client clocks drift: never trust a future timestamp, clamp it to now.
  return Math.min(Math.round(ms), now);
}

export async function ingestPing(riderId: string, input: PingInput) {
  const { lat, lng } = input;
  // GEOADD only accepts |lat| <= 85.05112878 (Web Mercator).
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85.05 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    throw E.validation('lat must be within ±85.05 and lng within ±180', { field: 'lat/lng' });
  }
  const now = Date.now();
  const ts = parseTs(input.ts, now);
  const heading = Number.isFinite(input.heading) ? String(Math.round(((input.heading! % 360) + 360) % 360)) : '';

  const [status, wasOnline, speedStr] = (await redis.eval(PING_LUA, 3, K.geoOnline, K.lastSeen, K.riderLoc(riderId), riderId, String(lat), String(lng), ts, now, heading, MAX_KMH)) as [string, number, string];
  pingsCounter.inc({ outcome: status });
  const speed = Number(speedStr);

  if (!wasOnline) {
    // Back online: reflect in Postgres (accept checks it) and pull waiting orders nearby.
    pool
      .query(`UPDATE riders SET status = 'ONLINE', last_seen_at = now(), last_lat = $2, last_lng = $3 WHERE id = $1 AND status = 'OFFLINE'`, [riderId, lat, lng])
      .then((r) => {
        if (r.rowCount) return kickWaitingOrdersNear({ lat, lng }, 'rider_online');
      })
      .catch((err) => logger.warn({ err, riderId }, 'mark online failed'));
  }

  if (status === 'ok') {
    redis.xadd(K.locStream, 'MAXLEN', '~', '200000', '*', 'r', riderId, 'lat', String(lat), 'lng', String(lng), 'ts', String(ts), 's', speed.toFixed(1), 'h', heading).catch(() => {});
    void fanOutLocation(riderId, { lat, lng, ts, speed, heading: heading ? Number(heading) : null });
  }
  return { accepted: true, status, online: true, ts: new Date(ts).toISOString() };
}

/** Push location + fresh ETA to every order this rider is carrying. */
async function fanOutLocation(riderId: string, loc: { lat: number; lng: number; ts: number; speed: number; heading: number | null }) {
  try {
    const orders = await redis.smembers(K.riderOrders(riderId));
    for (const orderId of orders) {
      // At most one location event per order per second, whatever the ping rate.
      const ok = await redis.set(K.locThrottle(orderId), '1', 'PX', 1000, 'NX');
      if (!ok) continue;
      const snap = await readTrackSnapshot(orderId);
      if (!snap || snap.status === 'DELIVERED' || snap.status === 'CANCELLED') {
        await redis.srem(K.riderOrders(riderId), orderId);
        continue;
      }
      const eta = await smoothEta(orderId, computeEta(snap, { lat: loc.lat, lng: loc.lng, speed_kmh: loc.speed, age_s: 0 }));
      await publishOrderEvent(orderId, 'location', {
        rider_id: riderId,
        lat: loc.lat,
        lng: loc.lng,
        heading: loc.heading,
        speed_kmh: Math.round(loc.speed * 10) / 10,
        ts: new Date(loc.ts).toISOString(),
        status: snap.status,
        ...eta,
      });
    }
  } catch (err) {
    logger.warn({ err, riderId }, 'location fan-out failed');
  }
}
