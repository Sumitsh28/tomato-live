/**
 * Configuration: every setting comes from the environment, is validated once at
 * boot, and is exposed as a typed, frozen object. A bad value stops startup with
 * a clear message instead of failing later at runtime.
 */

type Role = 'api' | 'worker' | 'all';

function str(name: string, def?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (def === undefined) throw new Error(`Missing required env var ${name}`);
    return def;
  }
  return v;
}

function num(name: string, def: number, min = -Infinity, max = Infinity): number {
  const raw = process.env[name];
  const v = raw === undefined || raw === '' ? def : Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) {
    throw new Error(`Env var ${name} must be a number in [${min}, ${max}], got "${raw}"`);
  }
  return v;
}

function bool(name: string, def: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  if (['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(raw.toLowerCase())) return false;
  throw new Error(`Env var ${name} must be a boolean, got "${raw}"`);
}

function list(name: string, def: number[]): number[] {
  const raw = process.env[name];
  if (!raw) return def;
  const out = raw.split(',').map((s) => Number(s.trim()));
  if (out.some((n) => !Number.isFinite(n) || n <= 0)) throw new Error(`Env var ${name} must be a list of positive numbers`);
  return out;
}

export function loadConfig() {
  const nodeEnv = str('NODE_ENV', 'development');
  const isTest = nodeEnv === 'test';
  const role = str('ROLE', 'all') as Role;
  if (!['api', 'worker', 'all'].includes(role)) throw new Error('ROLE must be api, worker or all');

  const jwtSecret = str('JWT_SECRET', nodeEnv === 'production' ? undefined : 'dev-only-insecure-secret-change-me-0123456789');
  if (nodeEnv === 'production' && jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters in production');

  const rateProfile = str('RATE_LIMIT_PROFILE', 'eval');
  if (!['eval', 'prod', 'off'].includes(rateProfile)) throw new Error('RATE_LIMIT_PROFILE must be eval, prod or off');

  return Object.freeze({
    nodeEnv,
    isTest,
    role,
    port: num('PORT', 3000, 1, 65535),
    host: str('HOST', '0.0.0.0'),
    publicBaseUrl: str('PUBLIC_BASE_URL', ''),
    trustProxy: num('TRUST_PROXY_HOPS', 1, 0, 10),
    logLevel: str('LOG_LEVEL', isTest ? 'silent' : 'info'),

    databaseUrl: str('DATABASE_URL', 'postgres://postgres@localhost:5432/tomato'),
    dbPoolMax: num('DB_POOL_MAX', 30, 2, 500),
    redisUrl: str('REDIS_URL', 'redis://localhost:6379'),
    redisPrefix: str('REDIS_PREFIX', 'tl'),

    jwtSecret,
    jwtIssuer: str('JWT_ISSUER', 'tomato-live'),
    jwtAudience: str('JWT_AUDIENCE', 'tomato-live-api'),
    jwtTtlSeconds: num('JWT_TTL_SECONDS', 24 * 3600, 60, 30 * 24 * 3600),

    adminEmail: str('ADMIN_EMAIL', 'admin@tomato.local'),
    adminPassword: str('ADMIN_PASSWORD', nodeEnv === 'production' ? undefined : 'admin-password-dev'),

    webhookSecret: str('WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
    webhookToleranceSeconds: num('WEBHOOK_TOLERANCE_SECONDS', 300, 1, 3600),
    webhookDuplicateStatus: num('WEBHOOK_DUPLICATE_STATUS', 409, 200, 499),
    paymentAmountTolerance: num('PAYMENT_AMOUNT_TOLERANCE', 0.01, 0, 1000),
    autoAcceptOnPayment: bool('AUTO_ACCEPT_ON_PAYMENT', false),

    enableEvalHooks: bool('ENABLE_EVAL_HOOKS', !['production'].includes(nodeEnv)),
    evalSeedOnline: bool('EVAL_SEED_ONLINE', true),
    evalSpreadMeters: num('EVAL_SPREAD_METERS', 1000, 0, 20000),

    offerTimeoutSeconds: num('OFFER_TIMEOUT_SECONDS', 30, 1, 600),
    riderOfflineSeconds: num('RIDER_OFFLINE_SECONDS', 60, 5, 3600),
    reassignAfterSilentSeconds: num('REASSIGN_AFTER_SILENT_SECONDS', 120, 10, 3600),
    dispatchRadiiKm: list('DISPATCH_RADII_KM', [3, 6, 10]),
    dispatchConcurrency: num('DISPATCH_CONCURRENCY', 32, 1, 512),
    rejectRetryAfterSeconds: num('REOFFER_SAME_RIDER_AFTER_SECONDS', 120, 0, 3600),

    pickupGeofenceMeters: num('PICKUP_GEOFENCE_METERS', 0, 0, 100000),
    allowRestaurantPickup: bool('ALLOW_RESTAURANT_PICKUP', false),
    hideForbiddenAs404: bool('HIDE_FORBIDDEN_AS_404', false),
    customerCancelWindowSeconds: num('CUSTOMER_CANCEL_WINDOW_SECONDS', 60, 0, 3600),

    featureBatching: bool('FEATURE_BATCHING', true),
    featureSurge: bool('FEATURE_SURGE', true),

    rateLimitProfile: rateProfile as 'eval' | 'prod' | 'off',

    // AI provider: Anthropic Claude if ANTHROPIC_API_KEY is set, else OpenAI if OPENAI_API_KEY is set,
    // else rule-based answers only. SUPPORT_PROVIDER forces one.
    anthropicApiKey: str('ANTHROPIC_API_KEY', ''),
    anthropicBaseUrl: str('ANTHROPIC_BASE_URL', ''),
    openaiApiKey: str('OPENAI_API_KEY', ''),
    openaiBaseUrl: str('OPENAI_BASE_URL', ''),
    supportProvider: str('SUPPORT_PROVIDER', 'auto') as 'auto' | 'anthropic' | 'openai' | 'rules',
    supportModel: str('SUPPORT_MODEL', ''),
    supportTimeoutMs: num('SUPPORT_TIMEOUT_MS', 6000, 500, 60000),

    sseHeartbeatMs: num('SSE_HEARTBEAT_MS', 15000, 1000, 120000),
    sseMaxPerUser: num('SSE_MAX_PER_USER', 20, 1, 1000),

    // Background loop toggles (tests drive these manually)
    runBackgroundLoops: bool('RUN_BACKGROUND_LOOPS', !isTest),
  });
}

export type Config = ReturnType<typeof loadConfig>;
export const config: Config = loadConfig();
