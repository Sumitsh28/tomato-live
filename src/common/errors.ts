import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { logger } from '../infra/logger.ts';

/** Every error the API returns has this shape: { error: { code, message, details?, request_id } } */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export const E = {
  validation: (message: string, details?: Record<string, unknown>) => new AppError(400, 'VALIDATION_ERROR', message, details),
  badRequest: (code: string, message: string, details?: Record<string, unknown>) => new AppError(400, code, message, details),
  unauthenticated: (message = 'Authentication required', code = 'UNAUTHENTICATED') => new AppError(401, code, message),
  forbidden: (message = 'You do not have access to this resource') => new AppError(403, 'FORBIDDEN', message),
  notFound: (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`),
  conflict: (code: string, message: string, details?: Record<string, unknown>) => new AppError(409, code, message, details),
  unprocessable: (code: string, message: string, details?: Record<string, unknown>) => new AppError(422, code, message, details),
  rateLimited: (retryAfterSec: number, scope: string) =>
    new AppError(429, 'RATE_LIMITED', 'Too many requests, slow down', { scope, retry_after_seconds: retryAfterSec }, { 'Retry-After': String(retryAfterSec) }),
  unavailable: (message = 'A dependency is unavailable, retry shortly') => new AppError(503, 'DEPENDENCY_UNAVAILABLE', message),
};

export function errorBody(req: FastifyRequest, code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details ? { details } : {}), request_id: req.id } };
}

export function registerErrorHandling(app: FastifyInstance) {
  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errorBody(req, 'ROUTE_NOT_FOUND', `Route ${req.method} ${req.url.split('?')[0]} not found`));
  });

  app.setErrorHandler((err: FastifyError & { validation?: any[]; validationContext?: string }, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof AppError) {
      if (err.headers) reply.headers(err.headers);
      return reply.code(err.status).send(errorBody(req, err.code, err.message, err.details));
    }
    if (err.validation) {
      const issues = err.validation.map((v: any) => ({
        field: `${err.validationContext ?? 'body'}${v.instancePath || ''}${v.params?.missingProperty ? '/' + v.params.missingProperty : ''}`,
        message: v.message,
      }));
      return reply.code(400).send(errorBody(req, 'VALIDATION_ERROR', 'Request validation failed', { issues }));
    }
    if (err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || (err as any).type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return reply.code(400).send(errorBody(req, 'MALFORMED_JSON', 'Request body is not valid JSON'));
    }
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send(errorBody(req, 'PAYLOAD_TOO_LARGE', 'Request body is too large'));
    }
    if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply.code(415).send(errorBody(req, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type: application/json'));
    }
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send(errorBody(req, err.code || 'BAD_REQUEST', err.message));
    }
    // Postgres: a constraint firing means a race lost cleanly, never a 500.
    const pgCode = (err as any)?.code;
    if (pgCode === '23505' || pgCode === '23514' || pgCode === '40001' || pgCode === '40P01' || pgCode === '55P03') {
      logger.warn({ err, reqId: req.id }, 'concurrency conflict surfaced as 409');
      return reply.code(409).send(errorBody(req, 'CONFLICT', 'The resource changed concurrently, retry the request'));
    }
    if (pgCode === '22P02') {
      return reply.code(400).send(errorBody(req, 'VALIDATION_ERROR', 'Malformed identifier or value'));
    }
    if (pgCode === 'ECONNREFUSED' || pgCode === '57P01' || /ECONNREFUSED|Connection is closed/.test(String(err.message))) {
      logger.error({ err, reqId: req.id }, 'dependency unavailable');
      return reply.code(503).send(errorBody(req, 'DEPENDENCY_UNAVAILABLE', 'A dependency is unavailable, retry shortly'));
    }
    logger.error({ err, reqId: req.id, url: req.url }, 'unhandled error');
    return reply.code(500).send(errorBody(req, 'INTERNAL', 'Something went wrong on our side'));
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}
/** Malformed ids are simply "not found" (never a 500 from a bad cast). */
export function assertUuid(v: unknown, what: string): string {
  if (!isUuid(v)) throw E.notFound(what);
  return v.toLowerCase();
}
