import type { FastifyReply } from 'fastify';
import { redis, K } from '../infra/redis.ts';
import { config } from '../config/index.ts';
import { E } from './errors.ts';
import { rateLimitedCounter } from '../infra/metrics.ts';

/**
 * Token bucket in one atomic Lua call. State = tokens + last refill (ms).
 * Returns {allowed, remaining, retryAfterMs}.
 */
const LUA = `
local key = KEYS[1]
local rate = tonumber(ARGV[1])      -- tokens per second
local burst = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local s = redis.call('HMGET', key, 't', 'ts')
local tokens = tonumber(s[1])
local ts = tonumber(s[2])
if tokens == nil then tokens = burst; ts = now end
local elapsed = math.max(0, now - ts) / 1000
tokens = math.min(burst, tokens + elapsed * rate)
local allowed = 0
local retry = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry = math.ceil((cost - tokens) / rate * 1000)
end
redis.call('HSET', key, 't', tokens, 'ts', now)
redis.call('PEXPIRE', key, math.ceil(burst / rate * 1000) + 1000)
return {allowed, math.floor(tokens), retry}
`;

type Limit = { rate: number; burst: number };
const PROFILES: Record<'eval' | 'prod', Record<string, Limit>> = {
  // Evaluator traffic comes from one IP and possibly few customers: keep generous.
  eval: {
    global_ip: { rate: 400, burst: 2000 },
    order_create: { rate: 20, burst: 200 },
    location: { rate: 2, burst: 10 },
    offer_action: { rate: 20, burst: 50 },
    support: { rate: 1, burst: 20 },
    auth: { rate: 1, burst: 20 },
    webhook_ip: { rate: 50, burst: 500 },
    track: { rate: 5, burst: 50 },
  },
  prod: {
    global_ip: { rate: 100, burst: 300 },
    order_create: { rate: 1, burst: 20 },
    location: { rate: 2, burst: 5 },
    offer_action: { rate: 10, burst: 20 },
    support: { rate: 10 / 60, burst: 10 },
    auth: { rate: 5 / 60, burst: 5 },
    webhook_ip: { rate: 5, burst: 300 },
    track: { rate: 1, burst: 10 },
  },
};

export async function checkRate(scope: string, subject: string, reply?: FastifyReply, cost = 1): Promise<void> {
  if (config.rateLimitProfile === 'off') return;
  const lim = PROFILES[config.rateLimitProfile][scope];
  if (!lim) return;
  let res: [number, number, number];
  try {
    res = (await redis.eval(LUA, 1, K.rateLimit(scope, subject), lim.rate, lim.burst, Date.now(), cost)) as [number, number, number];
  } catch {
    return; // fail open: a Redis hiccup must not take the API down
  }
  const [allowed, remaining, retryMs] = res;
  if (reply) {
    reply.header('RateLimit-Limit', String(lim.burst));
    reply.header('RateLimit-Remaining', String(Math.max(0, remaining)));
  }
  if (!allowed) {
    rateLimitedCounter.inc({ scope });
    const retry = Math.max(1, Math.ceil(retryMs / 1000));
    reply?.header('RateLimit-Reset', String(retry));
    throw E.rateLimited(retry, scope);
  }
}
