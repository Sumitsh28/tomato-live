export type LatLng = { lat: number; lng: number };

const R = 6_371_000; // earth radius, metres
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversine(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a to b, degrees 0..360. */
export function bearing(a: LatLng, b: LatLng): number {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function bearingDiff(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Point uniformly distributed within radiusM of center. */
export function jitter(center: LatLng, radiusM: number, rnd: () => number = Math.random): LatLng {
  const r = radiusM * Math.sqrt(rnd());
  const t = rnd() * 2 * Math.PI;
  const dLat = (r * Math.cos(t)) / 111_320;
  const dLng = (r * Math.sin(t)) / (111_320 * Math.max(0.01, Math.cos(rad(center.lat))));
  return { lat: clampLat(center.lat + dLat), lng: wrapLng(center.lng + dLng) };
}

/** Move from a toward b by at most stepM metres (used by the simulator). */
export function stepToward(a: LatLng, b: LatLng, stepM: number): LatLng {
  const d = haversine(a, b);
  if (d <= stepM || d === 0) return { ...b };
  const f = stepM / d;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
}

export function clampLat(v: number) {
  return Math.max(-89.9999, Math.min(89.9999, v));
}
export function wrapLng(v: number) {
  return ((((v + 180) % 360) + 360) % 360) - 180;
}

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0) // "null island" is a GPS failure, not a location
  );
}

/** ~1.1 km grid cell used for surge zones. */
export function zoneKey(p: LatLng): string {
  return `${Math.floor(p.lat / 0.01)}:${Math.floor(p.lng / 0.01)}`;
}
export function neighbourZones(p: LatLng): string[] {
  const a = Math.floor(p.lat / 0.01);
  const b = Math.floor(p.lng / 0.01);
  const out: string[] = [];
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) out.push(`${a + i}:${b + j}`);
  return out;
}
