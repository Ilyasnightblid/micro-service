/**
 * Events consumed by the catalog-service (queue catalog.events).
 * OrderCancelled -> release the stock reserved by the order, exactly once (invariant I4):
 * the reservation moves RESERVED -> RELEASED with a conditional update, in the same transaction
 * as the dedup row and the stock increments.
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { EventEnvelope } from '@shop/common';
import { releases } from './metrics.js';

export const CATALOG_BINDINGS = ['order.cancelled'];

export async function handleCatalogEvent(event: EventEnvelope, pool: pg.Pool, logger: FastifyBaseLogger): Promise<void> {
  const log = logger.child({ correlationId: event.correlationId, orderId: event.orderId, eventType: event.type });
  if (event.type !== 'OrderCancelled') {
    log.warn('Unexpected event type, acknowledged');
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount: firstTime } = await client.query(
      'INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [event.eventId],
    );
    if (!firstTime) {
      await client.query('ROLLBACK');
      log.info('Duplicate event ignored');
      return;
    }

    const { rows: [reservation] } = await client.query<{ id: string }>(
      `UPDATE reservations SET status = 'RELEASED', released_at = now()
        WHERE order_id = $1 AND status = 'RESERVED'
        RETURNING id`,
      [event.orderId],
    );
    if (reservation) {
      // Increment in variant order (same lock order as reservations).
      await client.query(
        `UPDATE variants v SET stock = v.stock + l.quantity
           FROM (SELECT variant_id, quantity FROM reservation_lines WHERE reservation_id = $1 ORDER BY variant_id) l
          WHERE v.variant_id = l.variant_id`,
        [reservation.id],
      );
    }
    await client.query('COMMIT');

    if (reservation) {
      releases.inc();
      log.info('Stock released');
    } else {
      log.info('No reservation to release (unknown order or already released)');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
