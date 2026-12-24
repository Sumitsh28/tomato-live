import pg from 'pg';
import { config } from '../config/index.ts';
import { logger } from './logger.ts';

// numeric -> JS number (money fits comfortably in a double at 2 decimals)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// int8 (bigserial, count(*)) -> number
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: `tomato-live-${config.role}`,
  // Every statement is bounded; a stuck query can never hold a request forever.
  statement_timeout: 10_000,
});

pool.on('error', (err) => logger.error({ err }, 'postgres pool error'));

export type Db = pg.PoolClient | pg.Pool;
export type Tx = pg.PoolClient;

export async function query<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = [], db: Db = pool) {
  return db.query<T>(text, params);
}

const RETRYABLE = new Set(['40001', '40P01', '55P03']); // serialization failure, deadlock, lock timeout

/**
 * Run fn inside a transaction. Deadlocks, serialization failures and lock
 * timeouts are retried (with jitter) because they are safe to retry: the
 * transaction rolled back completely.
 */
export async function withTx<T>(fn: (tx: Tx) => Promise<T>, opts: { retries?: number } = {}): Promise<T> {
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '3s'`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* connection may be broken; release below discards it */
      }
      if (RETRYABLE.has(err?.code) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 40 * (attempt + 1)));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export function isUniqueViolation(err: any, constraint?: string): boolean {
  return err?.code === '23505' && (!constraint || err?.constraint === constraint);
}
export function isCheckViolation(err: any, constraint?: string): boolean {
  return err?.code === '23514' && (!constraint || err?.constraint === constraint);
}
