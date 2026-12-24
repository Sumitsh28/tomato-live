import type { Tx } from './db.ts';

export type OutboxTopic = 'order.ready' | 'order.redispatch' | 'rider.freed' | 'order.cancelled' | 'order.assigned';

/**
 * Write an event in the SAME transaction as the state change that caused it.
 * If the transaction commits, the event will be published (at least once);
 * if it rolls back, the event never existed. pg_notify fires only on commit,
 * which wakes the relay immediately instead of waiting for its poll.
 */
export async function writeOutbox(tx: Tx, topic: OutboxTopic, key: string, payload: Record<string, unknown> = {}) {
  await tx.query(`INSERT INTO outbox (topic, key, payload) VALUES ($1, $2, $3)`, [topic, key, payload]);
  await tx.query(`SELECT pg_notify('tl_outbox', '')`);
}
