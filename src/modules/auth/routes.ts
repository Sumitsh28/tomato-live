import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { hash, verify } from '@node-rs/argon2';
import { pool, withTx, isUniqueViolation } from '../../infra/db.ts';
import { redis, K } from '../../infra/redis.ts';
import { config } from '../../config/index.ts';
import { auth, principal, signToken, bearerSecurity, type Role } from '../../common/auth.ts';
import { E } from '../../common/errors.ts';
import { newId } from '../../common/ids.ts';
import { checkRate } from '../../common/ratelimit.ts';
import { errResponses } from '../../common/schemas.ts';
import { isValidLatLng } from '../../common/geo.ts';
import { logger } from '../../infra/logger.ts';

const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

/** Creates the admin account from env on boot (idempotent). */
export async function seedAdmin() {
  const ex = await pool.query(`SELECT id FROM users WHERE email = $1`, [config.adminEmail.toLowerCase()]);
  if (ex.rowCount) return ex.rows[0].id as string;
  const id = newId();
  try {
    await pool.query(`INSERT INTO users (id, role, email, password_hash, name) VALUES ($1,'admin',$2,$3,'Ops admin')`, [id, config.adminEmail.toLowerCase(), await hash(config.adminPassword, ARGON)]);
    logger.info({ email: config.adminEmail }, 'admin user seeded');
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  return id;
}

/** Actor id for a user: the restaurant/customer/rider row id (tokens carry it as `sub`). */
async function actorIdFor(userId: string, role: Role): Promise<string> {
  if (role === 'admin') return userId;
  const table = { customer: 'customers', restaurant: 'restaurants', rider: 'riders' }[role];
  const r = await pool.query(`SELECT id FROM ${table} WHERE user_id = $1 LIMIT 1`, [userId]);
  if (!r.rowCount) throw E.unauthenticated('Account incomplete');
  return r.rows[0].id;
}

export async function authRoutes(app: FastifyInstance) {
  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Create a customer, restaurant or rider account',
        body: Type.Object({
          email: Type.String({ format: 'email', maxLength: 200 }),
          password: Type.String({ minLength: 8, maxLength: 200 }),
          role: Type.Union([Type.Literal('customer'), Type.Literal('restaurant'), Type.Literal('rider')]),
          name: Type.Optional(Type.String({ maxLength: 120 })),
          lat: Type.Optional(Type.Number()),
          lng: Type.Optional(Type.Number()),
          capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
          avg_prep_seconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 7200 })),
        }),
        response: { 201: Type.Object({ id: Type.String(), user_id: Type.String(), role: Type.String(), token: Type.String() }), ...errResponses(400, 409, 429) },
      },
    },
    async (req, reply) => {
      await checkRate('auth', req.ip, reply);
      const b = req.body as any;
      if (b.role === 'restaurant' && !isValidLatLng(b.lat, b.lng)) throw E.validation('Restaurants need a valid lat and lng');
      if ((b.lat !== undefined || b.lng !== undefined) && !isValidLatLng(b.lat, b.lng)) throw E.validation('lat/lng are invalid');
      const uid = newId();
      const aid = newId();
      const pw = await hash(b.password, ARGON);
      try {
        await withTx(async (tx) => {
          await tx.query(`INSERT INTO users (id, role, email, password_hash, name) VALUES ($1,$2,$3,$4,$5)`, [uid, b.role, b.email.toLowerCase(), pw, b.name ?? '']);
          if (b.role === 'customer') await tx.query(`INSERT INTO customers (id, user_id, name, default_lat, default_lng) VALUES ($1,$2,$3,$4,$5)`, [aid, uid, b.name ?? '', b.lat ?? null, b.lng ?? null]);
          if (b.role === 'restaurant') await tx.query(`INSERT INTO restaurants (id, user_id, name, lat, lng, avg_prep_seconds) VALUES ($1,$2,$3,$4,$5,$6)`, [aid, uid, b.name ?? 'Restaurant', b.lat, b.lng, b.avg_prep_seconds ?? 900]);
          if (b.role === 'rider') await tx.query(`INSERT INTO riders (id, user_id, name, capacity) VALUES ($1,$2,$3,$4)`, [aid, uid, b.name ?? '', b.capacity ?? 2]);
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw E.conflict('EMAIL_TAKEN', 'An account with this email already exists');
        throw err;
      }
      return reply.code(201).send({ id: aid, user_id: uid, role: b.role, token: signToken({ sub: aid, role: b.role, uid }) });
    },
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Log in (any role, including the env-seeded admin)',
        body: Type.Object({ email: Type.String({ maxLength: 200 }), password: Type.String({ maxLength: 200 }) }),
        response: { 200: Type.Object({ id: Type.String(), role: Type.String(), token: Type.String(), expires_in: Type.Integer() }), ...errResponses(400, 401, 429) },
      },
    },
    async (req, reply) => {
      const b = req.body as { email: string; password: string };
      await checkRate('auth', `${req.ip}:${b.email.toLowerCase()}`, reply);
      const r = await pool.query(`SELECT id, role, password_hash, token_version FROM users WHERE email = $1`, [b.email.toLowerCase()]);
      const u = r.rows[0];
      // Same work and same message whether or not the user exists (no user enumeration).
      const ok = u?.password_hash ? await verify(u.password_hash, b.password).catch(() => false) : (await hash('dummy-password', ARGON), false);
      if (!ok) throw E.unauthenticated('Invalid email or password', 'INVALID_CREDENTIALS');
      const sub = await actorIdFor(u.id, u.role);
      return { id: sub, role: u.role, token: signToken({ sub, role: u.role, uid: u.id, tv: u.token_version }), expires_in: config.jwtTtlSeconds };
    },
  );

  app.post(
    '/api/auth/logout-all',
    { preHandler: [auth('any')], schema: { tags: ['auth'], summary: 'Revoke every token of the current user', security: bearerSecurity } },
    async (req) => {
      const p = principal(req);
      await pool.query(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [p.uid]);
      await redis.del(K.tokenVersion(p.uid));
      return { revoked: true };
    },
  );

  app.get('/api/auth/me', { preHandler: [auth('any')], schema: { tags: ['auth'], summary: 'Who am I', security: bearerSecurity } }, async (req) => principal(req));
}
