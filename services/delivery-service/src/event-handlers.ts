/**
 * Events consumed by the delivery-service (queue delivery.events).
 * OrderReady     -> the order waits for a courier (pending_assignments); a FREE courier is assigned at once
 *                   when there is one, otherwise as soon as one becomes free.
 * OrderCancelled -> the order is recorded as cancelled (a late OrderReady is then ignored), removed from the
 *                   waiting list, and an ASSIGNED delivery is cancelled and its courier freed (Diagram 4c).
 * Dedup row and effects are written in one transaction.
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { EventEnvelope } from '@shop/common';
import { assignWaitingOrders } from './assignment.js';
import { assignments, deliveryTransitions } from './metrics.js';

export const DELIVERY_BINDINGS = ['order.ready', 'order.cancelled'];

export async function handleDeliveryEvent(event: EventEnvelope, pool: pg.Pool, logger: FastifyBaseLogger): Promise<void> {
  const log = logger.child({ correlationId: event.correlationId, orderId: event.orderId, eventType: event.type });
  if (event.type !== 'OrderReady' && event.type !== 'OrderCancelled') {
    log.warn('Unexpected event type, acknowledged');
    return;
  }

  let assigned = 0;
  let cancelledDelivery = false;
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

    if (event.type === 'OrderReady') {
      const { rowCount: cancelled } = await client.query('SELECT 1 FROM cancelled_orders WHERE order_id = $1', [event.orderId]);
      if (cancelled) {
        log.info('Order already cancelled, no assignment');
      } else {
        await client.query(
          `INSERT INTO pending_assignments (order_id, pickup_zone, delivery_address, correlation_id)
           VALUES ($1, $2, $3::jsonb, $4) ON CONFLICT (order_id) DO NOTHING`,
          [event.orderId, String(event.payload.pickupZone ?? ''), JSON.stringify(event.payload.deliveryAddress ?? {}), event.correlationId],
        );
        assigned = await assignWaitingOrders(client, log);
        if (assigned === 0) log.info('No free courier: the order waits for one');
      }
    } else {
      await client.query('INSERT INTO cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [event.orderId]);
      await client.query('DELETE FROM pending_assignments WHERE order_id = $1', [event.orderId]);
      const { rows: [delivery] } = await client.query<{ id: string; courier_id: string }>(
        `UPDATE deliveries SET state = 'CANCELLED', ended_at = now()
          WHERE order_id = $1 AND state = 'ASSIGNED'
          RETURNING id, courier_id`,
        [event.orderId],
      );
      if (delivery) {
        await client.query(`UPDATE couriers SET status = 'FREE' WHERE id = $1`, [delivery.courier_id]);
        cancelledDelivery = true;
        log.info({ deliveryId: delivery.id, courierId: delivery.courier_id }, 'Delivery cancelled, courier freed');
        assigned = await assignWaitingOrders(client, log);
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (assigned > 0) assignments.inc(assigned);
  if (cancelledDelivery) deliveryTransitions.inc({ to: 'CANCELLED' });
}
