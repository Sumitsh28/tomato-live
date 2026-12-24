import pino from 'pino';
import { config } from '../config/index.ts';

export const redactPaths = [
  'req.headers.authorization',
  'req.headers["x-signature"]',
  'req.headers.cookie',
  'password',
  '*.password',
  'token',
  '*.token',
];

export const logger = pino({
  level: config.logLevel,
  base: { svc: 'tomato-live', role: config.role },
  redact: { paths: redactPaths, censor: '[redacted]' },
  timestamp: pino.stdTimeFunctions.isoTime,
});
