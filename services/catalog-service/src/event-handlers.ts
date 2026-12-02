/**
 * Event handlers for catalog-service.
 * OrderCancelled → release the stock reserved by the order (exactly once).
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { EventEnvelope } from './messaging.js';

export async function handleCatalogEvent(
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  if (event.type !== 'OrderCancelled') {
    logger.warn({ type: event.type }, 'Unknown event type, acking');
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Dedup.
    await client.query('INSERT INTO processed_events (event_id) VALUES ($1)', [event.eventId]);

    // Release: only if the reservation is currently RESERVED (exactly once).
    const { rows: [reservation] } = await client.query<{
      id: string;
    }>(
      `UPDATE reservations SET status = 'RELEASED', released_at = now()
        WHERE order_id = $1 AND status = 'RESERVED'
        RETURNING id`,
      [event.orderId],
    );

    if (reservation) {
      // Add back the quantities.
      const { rows: lines } = await client.query<{ variant_id: string; quantity: number }>(
        'SELECT variant_id, quantity FROM reservation_lines WHERE reservation_id = $1',
        [reservation.id],
      );
      for (const line of lines) {
        await client.query(
          'UPDATE variants SET stock = stock + $2 WHERE variant_id = $1',
          [line.variant_id, line.quantity],
        );
      }
      logger.info({ orderId: event.orderId }, 'Stock released for cancelled order');
    } else {
      logger.info({ orderId: event.orderId }, 'No reservation to release (unknown order or already released)');
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
