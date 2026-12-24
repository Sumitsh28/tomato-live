import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config/index.ts';
import { logger } from './infra/logger.ts';
import { pool } from './infra/db.ts';
import { redis } from './infra/redis.ts';
import { registry, httpDuration } from './infra/metrics.ts';
import { registerErrorHandling } from './common/errors.ts';
import { checkRate } from './common/ratelimit.ts';
import { ErrorSchema, OrderSchema } from './common/schemas.ts';
import { newId } from './common/ids.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { orderRoutes } from './modules/orders/routes.ts';
import { paymentRoutes } from './modules/payments/routes.ts';
import { riderRoutes } from './modules/riders/routes.ts';
import { trackingRoutes } from './modules/tracking/routes.ts';
import { supportRoutes } from './modules/support/routes.ts';
import { adminRoutes } from './modules/admin/routes.ts';
import { evalRoutes } from './modules/eval/routes.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const UNLIMITED = new Set(['/health', '/ready', '/metrics']);

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger,
    disableRequestLogging: config.isTest,
    // Trust exactly N proxy hops, so X-Forwarded-For can't be spoofed to dodge IP limits.
    trustProxy: (_addr: string, hop: number) => hop < config.trustProxy,
    bodyLimit: 64 * 1024,
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && /^[\w.-]{1,64}$/.test(h) ? h : `req_${newId()}`;
    },
    // Slowloris protection; SSE streams set their own socket timeout to 0.
    connectionTimeout: 0,
    keepAliveTimeout: 72_000,
    requestTimeout: 30_000,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: 'array', allErrors: false } },
  }) as unknown as FastifyInstance;

  registerErrorHandling(app);

  // JSON parser: an empty body is "no body" (some clients POST accept with a JSON
  // content type and nothing in it), and prototype-pollution keys are dropped.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : String(body ?? '');
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text, (k, v) => (k === '__proto__' || k === 'constructor' ? undefined : v)));
    } catch {
      const err: any = new Error('Request body is not valid JSON');
      err.statusCode = 400;
      err.code = 'FST_ERR_CTP_INVALID_JSON_BODY';
      done(err, undefined);
    }
  });
  app.addSchema(ErrorSchema);
  app.addSchema(OrderSchema);

  await app.register(cors, { origin: true, exposedHeaders: ['Idempotent-Replayed', 'RateLimit-Limit', 'RateLimit-Remaining', 'Retry-After', 'X-Request-Id'] });
  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: false });
  await app.register(websocket, { options: { maxPayload: 16 * 1024 } });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live API',
        version: '1.0.0',
        description:
          'Order dispatch and live tracking backend. Auth: `Authorization: Bearer <JWT>` (roles customer, restaurant, rider, admin). Every error is `{ "error": { "code", "message", "details?", "request_id" } }`. Realtime: SSE at `GET /api/orders/{id}/track` or WebSocket at `GET /ws`.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: [
        { name: 'orders', description: 'Order lifecycle and state machine' },
        { name: 'payments', description: 'Signed payment webhook' },
        { name: 'riders', description: 'Location pings and offers' },
        { name: 'tracking', description: 'Realtime tracking (SSE / WebSocket)' },
        { name: 'support', description: 'AI support grounded in real order data' },
        { name: 'auth', description: 'Accounts and tokens' },
        { name: 'admin', description: 'Ops: invariants, surge, delays, reassignment' },
        { name: 'eval', description: 'Test hooks (ENABLE_EVAL_HOOKS=true)' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true } });

  // Global per-IP limit (high on purpose; per-user limits live on routes).
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0]!;
    if (UNLIMITED.has(path) || path.startsWith('/docs') || path.startsWith('/ops')) return;
    await checkRate('global_ip', req.ip, reply);
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? 'unmatched';
    httpDuration.observe({ method: req.method, route, status: String(reply.statusCode) }, reply.elapsedTime / 1000);
  });
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Request-Id', req.id);
    return payload;
  });

  app.get('/health', { schema: { hide: true } }, async () => ({ status: 'ok', role: config.role, uptime_s: Math.round(process.uptime()) }));
  app.get('/ready', { schema: { hide: true } }, async (_req, reply) => {
    const checks: Record<string, string> = {};
    try {
      await pool.query('SELECT 1');
      checks.postgres = 'ok';
    } catch {
      checks.postgres = 'down';
    }
    try {
      await redis.ping();
      checks.redis = 'ok';
    } catch {
      checks.redis = 'down';
    }
    const ok = Object.values(checks).every((v) => v === 'ok');
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ready' : 'not_ready', checks });
  });
  app.get('/metrics', { schema: { hide: true } }, async (_req, reply) => {
    reply.header('Content-Type', registry.contentType);
    return registry.metrics();
  });
  app.get('/', { schema: { hide: true } }, async () => ({ name: 'Tomato Live API', docs: '/docs', openapi: '/docs/json', health: '/health', ops_map: '/ops' }));
  app.get('/ops', { schema: { hide: true } }, async (_req, reply) => {
    const html = await readFile(join(root, 'public/ops/index.html'), 'utf8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(adminRoutes);
  if (config.enableEvalHooks) await app.register(evalRoutes);

  return app;
}
