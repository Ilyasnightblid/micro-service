import type pg from 'pg';
import { EVENTS_EXCHANGE, type ConfirmChannel } from './broker.ts';
import { inTransaction } from './db.ts';

type Log = { error: (obj: object, msg: string) => void; debug: (obj: object, msg: string) => void };

const BATCH = 50;

/**
 * Outbox relay: publishes unsent outbox rows as persistent messages with publisher confirms, then marks them sent.
 * Several replicas can run it: rows are picked with FOR UPDATE SKIP LOCKED, so a row is normally published once.
 * A crash between the confirm and the commit publishes the row again (at least once; consumers deduplicate).
 * Returns a function that stops the loop.
 */
export function startOutboxRelay(pool: pg.Pool, channel: ConfirmChannel, log: Log, intervalMs = 200): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const publishBatch = () =>
    inTransaction(pool, async (client) => {
      const { rows } = await client.query<{ event_id: string; routing_key: string; payload: { type: string; correlationId?: string } }>(
        `SELECT event_id, routing_key, payload FROM outbox
          WHERE sent_at IS NULL ORDER BY created_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`,
      );
      if (rows.length === 0) return 0;
      for (const row of rows) {
        channel.publish(EVENTS_EXCHANGE, row.routing_key, Buffer.from(JSON.stringify(row.payload)), {
          persistent: true,
          contentType: 'application/json',
          messageId: row.event_id,
          type: row.payload.type,
          headers: { 'x-correlation-id': row.payload.correlationId ?? '' },
        });
      }
      await channel.waitForConfirms(); // throws if the broker refused a message: rollback, retried next tick
      await client.query('UPDATE outbox SET sent_at = now() WHERE event_id = ANY($1::uuid[])', [rows.map((r) => r.event_id)]);
      log.debug({ count: rows.length }, 'outbox events published');
      return rows.length;
    });

  const tick = async () => {
    try {
      while (!stopped && (await publishBatch()) === BATCH) {
        // a full batch: there may be more, continue at once
      }
    } catch (err) {
      log.error({ err }, 'outbox relay failed, will retry');
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, intervalMs);

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
