import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureCheck =
  | { ok: true; t: number }
  | { ok: false; status: 400 | 401; code: 'INVALID_SIGNATURE_HEADER' | 'INVALID_SIGNATURE' | 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE'; message: string };

/**
 * Verify `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 * - computed over the exact raw bytes received (never re-serialised JSON)
 * - secret used as its literal UTF-8 bytes
 * - constant-time comparison, after a length check
 * - several v1 values allowed (secret rotation); hex case-insensitive
 * - timestamp must be within `toleranceSec` of now (blocks replays of captured requests)
 */
export function verifySignature(header: unknown, rawBody: Buffer, secret: string, toleranceSec: number, nowSec = Math.floor(Date.now() / 1000)): SignatureCheck {
  if (typeof header !== 'string' || header.length === 0 || header.length > 2048) {
    return { ok: false, status: 400, code: 'INVALID_SIGNATURE_HEADER', message: 'Missing X-Signature header' };
  }
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't' && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === 'v1' && /^[0-9a-fA-F]+$/.test(v)) v1.push(v.toLowerCase());
  }
  if (t === null || v1.length === 0) {
    return { ok: false, status: 400, code: 'INVALID_SIGNATURE_HEADER', message: 'X-Signature must look like t=<unix>,v1=<hex>' };
  }
  if (Math.abs(nowSec - t) > toleranceSec) {
    return { ok: false, status: 401, code: 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE', message: `Signature timestamp is outside the ${toleranceSec}s tolerance window` };
  }
  const expected = createHmac('sha256', Buffer.from(secret, 'utf8')).update(Buffer.concat([Buffer.from(`${t}.`, 'utf8'), rawBody])).digest();
  for (const candidate of v1) {
    const given = Buffer.from(candidate, 'hex');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return { ok: true, t };
  }
  return { ok: false, status: 401, code: 'INVALID_SIGNATURE', message: 'Signature does not match' };
}

/** Helper for tests, the simulator and docs. */
export function signPayload(rawBody: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${sig}`;
}
