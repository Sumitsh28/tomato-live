import pg from 'pg';
import { Redis } from 'ioredis';

/** Fresh schema + empty Redis DB before the suite. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_test';
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.end();
  const r = new Redis(process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1');
  await r.flushdb();
  r.disconnect();
  process.env.DATABASE_URL = url;
  const { migrate } = await import('../src/infra/migrate.ts');
  const { pool } = await import('../src/infra/db.ts');
  await migrate();
  await pool.end();
}
