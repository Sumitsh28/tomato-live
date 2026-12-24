import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config/index.ts';
import { E } from './errors.ts';
import { redis, K } from '../infra/redis.ts';
import { pool } from '../infra/db.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type Principal = { sub: string; role: Role; uid: string; tv: number };

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const HEADER = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

/**
 * Minimal HS256 JWT. Hand-rolled on purpose: the algorithm is pinned (no
 * "alg: none", no RS/HS confusion), and iss/aud/exp/nbf are always checked.
 */
export function signToken(p: Omit<Principal, 'tv'> & { tv?: number }, ttlSeconds = config.jwtTtlSeconds, extra: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: p.sub, role: p.role, uid: p.uid, tv: p.tv ?? 0, iss: config.jwtIssuer, aud: config.jwtAudience, iat: now, nbf: now - 5, exp: now + ttlSeconds, ...extra };
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac('sha256', config.jwtSecret).update(`${HEADER}.${body}`).digest('base64url');
  return `${HEADER}.${body}.${sig}`;
}

export function verifyToken(token: string): Principal & Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3) throw E.unauthenticated('Malformed token', 'INVALID_TOKEN');
  const [h, b, s] = parts as [string, string, string];
  let header: any;
  let payload: any;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(b, 'base64url').toString('utf8'));
  } catch {
    throw E.unauthenticated('Malformed token', 'INVALID_TOKEN');
  }
  if (header?.alg !== 'HS256') throw E.unauthenticated('Unsupported token algorithm', 'INVALID_TOKEN');
  const expected = createHmac('sha256', config.jwtSecret).update(`${h}.${b}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw E.unauthenticated('Invalid token signature', 'INVALID_TOKEN');
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < now) throw E.unauthenticated('Token expired', 'TOKEN_EXPIRED');
  if (typeof payload.nbf === 'number' && payload.nbf > now + 5) throw E.unauthenticated('Token not yet valid', 'INVALID_TOKEN');
  if (payload.iss !== config.jwtIssuer || payload.aud !== config.jwtAudience) throw E.unauthenticated('Token issuer or audience mismatch', 'INVALID_TOKEN');
  if (!['customer', 'restaurant', 'rider', 'admin'].includes(payload.role) || typeof payload.sub !== 'string' || typeof payload.uid !== 'string') {
    throw E.unauthenticated('Token claims invalid', 'INVALID_TOKEN');
  }
  return payload;
}

/** token_version lets us revoke every token of a user (logout everywhere, ban). Cached in Redis. */
async function currentTokenVersion(uid: string): Promise<number | null> {
  const cached = await redis.get(K.tokenVersion(uid));
  if (cached !== null) return Number(cached);
  const r = await pool.query('SELECT token_version FROM users WHERE id = $1', [uid]);
  if (!r.rowCount) return null;
  const tv = r.rows[0].token_version as number;
  await redis.set(K.tokenVersion(uid), String(tv), 'EX', 600);
  return tv;
}

export function extractToken(req: FastifyRequest, allowQuery = false): string | null {
  const h = req.headers.authorization;
  if (typeof h === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(h.trim());
    if (m) return m[1]!.trim();
  }
  if (allowQuery) {
    const q = (req.query as Record<string, unknown> | undefined)?.token;
    if (typeof q === 'string' && q.length > 0) return q;
  }
  return null;
}

export async function authenticateRequest(req: FastifyRequest, allowQuery = false): Promise<Principal> {
  const token = extractToken(req, allowQuery);
  if (!token) throw E.unauthenticated();
  const p = verifyToken(token);
  if (p.role !== 'admin' || p.uid !== 'admin') {
    const tv = await currentTokenVersion(p.uid);
    if (tv === null) throw E.unauthenticated('User no longer exists', 'INVALID_TOKEN');
    if (tv !== p.tv) throw E.unauthenticated('Token has been revoked', 'TOKEN_REVOKED');
  }
  const principal: Principal = { sub: p.sub, role: p.role, uid: p.uid, tv: p.tv };
  req.principal = principal;
  return principal;
}

/** Fastify preHandler factory: authenticate, then require one of the roles. */
export function auth(roles: Role[] | 'any' = 'any', opts: { allowQueryToken?: boolean } = {}) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const p = await authenticateRequest(req, opts.allowQueryToken ?? false);
    if (roles !== 'any' && !roles.includes(p.role)) throw E.forbidden(`This endpoint requires role: ${roles.join(' or ')}`);
  };
}

export function principal(req: FastifyRequest): Principal {
  if (!req.principal) throw E.unauthenticated();
  return req.principal;
}

/** Path ownership: riders can only act on /riders/<their own id>/... */
export function assertSelfOrAdmin(p: Principal, id: string) {
  if (p.role === 'admin') return;
  if (p.sub !== id) throw E.forbidden('You can only act on your own resources');
}

export const bearerSecurity = [{ bearerAuth: [] }];
