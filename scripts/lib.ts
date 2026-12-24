import { createHmac } from 'node:crypto';

export const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
export const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

export type Res<T = any> = { status: number; body: T; headers: Headers; ms: number };

export async function api<T = any>(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {}): Promise<Res<T>> {
  const t0 = performance.now();
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) body = JSON.stringify(opts.body);
  if (body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
  const r = await fetch(BASE + path, { method, headers, body });
  const text = await r.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* not json */
  }
  return { status: r.status, body: parsed, headers: r.headers, ms: performance.now() - t0 };
}

export function sign(raw: string, t = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET) {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
}

export async function pay(orderId: string, amount: number, eventId = `evt_${orderId}`) {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sign(raw) } });
}

export type SseEvent = { id?: string; event: string; data: any };

/** Minimal SSE client over fetch (works with headers, unlike EventSource). */
export function openSse(path: string, token: string, onEvent: (e: SseEvent) => void, extraHeaders: Record<string, string> = {}) {
  const ctrl = new AbortController();
  const done = (async () => {
    const r = await fetch(BASE + path, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', ...extraHeaders }, signal: ctrl.signal });
    if (!r.ok || !r.body) throw new Error(`SSE ${r.status}`);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const e: SseEvent = { event: 'message', data: null };
        const data: string[] = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith(':')) continue;
          const [k, ...rest] = line.split(':');
          const v = rest.join(':').replace(/^ /, '');
          if (k === 'id') e.id = v;
          else if (k === 'event') e.event = v;
          else if (k === 'data') data.push(v);
        }
        if (!data.length) continue;
        try {
          e.data = JSON.parse(data.join('\n'));
        } catch {
          e.data = data.join('\n');
        }
        onEvent(e);
      }
    }
  })().catch((err) => {
    if (err?.name !== 'AbortError') throw err;
  });
  return { close: () => ctrl.abort(), done };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function step(a: { lat: number; lng: number }, b: { lat: number; lng: number }, meters: number) {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  const d = 2 * R * Math.asin(Math.sqrt(h));
  if (d <= meters) return { ...b, arrived: true, dist: d };
  const f = meters / d;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f, arrived: false, dist: d };
}

export function pct(xs: number[], p: number) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

export async function adminToken(): Promise<string> {
  const r = await api('POST', '/api/auth/login', { body: { email: process.env.ADMIN_EMAIL ?? 'admin@tomato.local', password: process.env.ADMIN_PASSWORD ?? 'admin-password-dev' } });
  if (r.status !== 200) throw new Error(`admin login failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.token;
}
