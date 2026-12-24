import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'tl_' });

export const httpDuration = new client.Histogram({
  name: 'tl_http_request_duration_seconds',
  help: 'HTTP request latency by route',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});

export const readyToOffer = new client.Histogram({
  name: 'tl_dispatch_ready_to_offer_seconds',
  help: 'Time from order READY (or last expiry) to an offer being created',
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120],
  registers: [registry],
});

export const readyToAssigned = new client.Histogram({
  name: 'tl_dispatch_ready_to_assigned_seconds',
  help: 'Time from order READY to a rider accepting',
  buckets: [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300],
  registers: [registry],
});

export const offersCounter = new client.Counter({
  name: 'tl_offers_total',
  help: 'Offer lifecycle events',
  labelNames: ['event'],
  registers: [registry],
});

export const pingsCounter = new client.Counter({
  name: 'tl_location_pings_total',
  help: 'Location pings by outcome',
  labelNames: ['outcome'],
  registers: [registry],
});

export const webhookCounter = new client.Counter({
  name: 'tl_webhooks_total',
  help: 'Payment webhook outcomes',
  labelNames: ['outcome'],
  registers: [registry],
});

export const sseGauge = new client.Gauge({
  name: 'tl_sse_connections',
  help: 'Open SSE/WS tracking connections on this instance',
  registers: [registry],
});

export const invariantViolations = new client.Gauge({
  name: 'tl_invariant_violations',
  help: 'Count of invariant violations found by the auditor (must be 0)',
  labelNames: ['check'],
  registers: [registry],
});

export const supportCounter = new client.Counter({
  name: 'tl_support_answers_total',
  help: 'Support answers by mode',
  labelNames: ['mode'],
  registers: [registry],
});

export const rateLimitedCounter = new client.Counter({
  name: 'tl_rate_limited_total',
  help: 'Requests rejected by the rate limiter',
  labelNames: ['scope'],
  registers: [registry],
});
