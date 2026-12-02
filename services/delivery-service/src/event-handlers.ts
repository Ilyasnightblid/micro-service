/**
 * Event handlers for delivery-service.
 * OrderReady → assign a FREE courier, publish CourierAssigned.
 * OrderCancelled → record cancellation; if delivery is ASSIGNED, cancel it and free the courier.
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { EventEnvelope } from './messaging.js';
import { randomUUID } from 'node:crypto';

function buildEnvelope(
  type: string,
  orderId: string,
  correlationId: string,
  payload: Record<string, unknown>,
): { eventId: string; envelope: Record<string, unknown> } {
  const eventId = randomUUID();
  return {
    eventId,
    envelope: {
      eventId,
      type,
      version: 1,
      occurredAt: new Date().toISOString(),
      correlationId,
      orderId,
      payload,
    },
  };
}

export async function handleDeliveryEvent(
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  switch (event.type) {
    case 'OrderReady':
      await handleOrderReady(event, pool, logger);
      break;
    case 'OrderCancelled':
      await handleOrderCancelled(event, pool, logger);
      break;
    default:
      logger.warn({ type: event.type }, 'Unknown event type, acking');
  }
}

async function handleOrderReady(
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  const { orderId, correlationId, payload } = event;
  const pickupZone = (payload.pickupZone as string) ?? '';
  const deliveryAddress = payload.deliveryAddress as Record<string, unknown>;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Dedup.
    await client.query('INSERT INTO processed_events (event_id) VALUES ($1)', [event.eventId]);

    // Check if the order was already cancelled.
    const { rows: [cancelled] } = await client.query(
      'SELECT 1 FROM cancelled_orders WHERE order_id = $1',
      [orderId],
    );
    if (cancelled) {
      logger.info({ orderId }, 'Order already cancelled, skipping assignment');
      await client.query('COMMIT');
      return;
    }

    // Pick a FREE courier atomically (SKIP LOCKED for concurrent replicas).
    const { rows: [courier] } = await client.query<{ id: string }>(
      `UPDATE couriers SET status = 'BUSY'
        WHERE id = (
          SELECT id FROM couriers WHERE status = 'FREE' LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        RETURNING id`,
    );

    if (!courier) {
      // No free courier: reject for retry (retry queue, 5 s).
      await client.query('ROLLBACK');
      logger.warn({ orderId }, 'No free courier, rejecting for retry');
      throw new Error('No free courier available');
    }

    // Insert the delivery.
    const deliveryId = randomUUID();
    try {
      await client.query(
        `INSERT INTO deliveries (id, order_id, courier_id, pickup_zone, delivery_address)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [deliveryId, orderId, courier.id, pickupZone, JSON.stringify(deliveryAddress)],
      );
    } catch (err) {
      // Unique violation on order_id (already assigned): ack (idempotent).
      if ((err as { code?: string }).code === '23505') {
        await client.query('ROLLBACK');
        logger.info({ orderId }, 'Delivery already exists for this order, acking');
        return;
      }
      throw err;
    }

    // Outbox: CourierAssigned.
    const { eventId, envelope } = buildEnvelope('CourierAssigned', orderId, correlationId, {
      deliveryId,
      courierId: courier.id,
    });
    await client.query(
      'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
      [eventId, 'CourierAssigned', 'courier.assigned', JSON.stringify(envelope)],
    );

    await client.query('COMMIT');
    logger.info({ orderId, deliveryId, courierId: courier.id }, 'Courier assigned');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function handleOrderCancelled(
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  const { orderId } = event;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO processed_events (event_id) VALUES ($1)', [event.eventId]);

    // Record cancellation.
    await client.query(
      'INSERT INTO cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [orderId],
    );

    // If a delivery is ASSIGNED (not yet started), cancel it and free the courier.
    const { rows: [delivery] } = await client.query<{ id: string; courier_id: string }>(
      `UPDATE deliveries SET state = 'CANCELLED', ended_at = now()
        WHERE order_id = $1 AND state = 'ASSIGNED'
        RETURNING id, courier_id`,
      [orderId],
    );

    if (delivery) {
      await client.query(
        `UPDATE couriers SET status = 'FREE' WHERE id = $1`,
        [delivery.courier_id],
      );
      logger.info({ orderId, deliveryId: delivery.id }, 'Delivery cancelled, courier freed');
    } else {
      logger.info({ orderId }, 'No ASSIGNED delivery to cancel');
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
