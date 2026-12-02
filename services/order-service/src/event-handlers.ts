/**
 * Event handlers for the order-service consumer.
 * Each incoming event applies a state transition via the state machine.
 * PaymentRefunded is special: no state change, only a history row.
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { EventEnvelope } from './messaging.js';
import { nextState, type TransitionAction } from './state-machine.js';
import type { OrderState, CancellationReason } from './types.js';
import { randomUUID } from 'node:crypto';

interface OrderRow {
  id: string;
  state: string;
  version: number;
  delivery_address: unknown;
  customer_id: string;
}

/** Map event type → state machine action. */
const EVENT_ACTION_MAP: Record<string, TransitionAction> = {
  PaymentSucceeded: 'payment_succeeded',
  PaymentFailed: 'payment_failed',
  CourierAssigned: 'courier_assigned',
  DeliveryStarted: 'delivery_started',
  DeliveryCompleted: 'delivery_completed',
  DeliveryFailed: 'delivery_failed',
};

/**
 * Handle an incoming event: apply the transition, write history + outbox + dedup
 * in one transaction. Stale events on a final or incompatible state are acked silently.
 */
export async function handleOrderEvent(
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  // PaymentRefunded: no state change, add a history row.
  if (event.type === 'PaymentRefunded') {
    await handlePaymentRefunded(event, pool, logger);
    return;
  }

  const action = EVENT_ACTION_MAP[event.type];
  if (!action) {
    logger.warn({ type: event.type }, 'Unknown event type, acking');
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Dedup: insert processed_events (fails on duplicate → rollback → already handled).
    await client.query(
      'INSERT INTO processed_events (event_id) VALUES ($1)',
      [event.eventId],
    );

    const { rows: [order] } = await client.query<OrderRow>(
      'SELECT id, state, version, delivery_address, customer_id FROM orders WHERE id = $1 FOR UPDATE',
      [event.orderId],
    );

    if (!order) {
      logger.warn({ orderId: event.orderId, type: event.type }, 'Order not found, acking stale event');
      await client.query('COMMIT');
      return;
    }

    const result = nextState(order.state as OrderState, action, 'admin');

    if (!result.allowed) {
      // Stale event (order already in a final state or incompatible state): ack and log.
      logger.info(
        { orderId: event.orderId, type: event.type, currentState: order.state },
        'Stale event, transition not allowed — acking',
      );
      await client.query('COMMIT');
      return;
    }

    // Determine cancellation reason for PaymentFailed.
    const cancelReason: CancellationReason | null =
      event.type === 'PaymentFailed' ? 'PAYMENT_FAILED' : null;

    // Apply the transition with optimistic concurrency.
    const { rowCount } = await client.query(
      `UPDATE orders
          SET state = $1, version = version + 1, updated_at = now(),
              cancellation_reason = COALESCE($5, cancellation_reason)
        WHERE id = $2 AND state = $3 AND version = $4`,
      [result.nextState, order.id, order.state, order.version, cancelReason],
    );

    if (rowCount === 0) {
      // Lost race (another consumer or HTTP request got there first).
      await client.query('ROLLBACK');
      logger.info({ orderId: event.orderId, type: event.type }, 'Optimistic lock conflict, will retry');
      throw new Error('Optimistic lock conflict');
    }

    // History row.
    await client.query(
      'INSERT INTO order_history (order_id, state, reason) VALUES ($1, $2, $3)',
      [order.id, result.nextState, event.type],
    );

    // If the transition produces an event, write it to the outbox.
    if (result.eventType) {
      const eventPayload: Record<string, unknown> =
        result.eventType === 'OrderCancelled'
          ? { reason: cancelReason ?? 'PAYMENT_FAILED', previousState: order.state }
          : {};
      const eventId = randomUUID();
      const envelope = {
        eventId,
        type: result.eventType,
        version: 1,
        occurredAt: new Date().toISOString(),
        correlationId: event.correlationId,
        orderId: event.orderId,
        payload: eventPayload,
      };
      await client.query(
        'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
        [eventId, result.eventType, result.routingKey, JSON.stringify(envelope)],
      );
    }

    await client.query('COMMIT');
    logger.info(
      { orderId: event.orderId, type: event.type, from: order.state, to: result.nextState },
      'Transition applied',
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** PaymentRefunded: no state change, add a history row and record the dedup. */
async function handlePaymentRefunded(
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO processed_events (event_id) VALUES ($1)',
      [event.eventId],
    );
    await client.query(
      `INSERT INTO order_history (order_id, state, reason)
       VALUES ($1, (SELECT state FROM orders WHERE id = $1), 'PaymentRefunded')`,
      [event.orderId],
    );
    await client.query('COMMIT');
    logger.info({ orderId: event.orderId }, 'PaymentRefunded recorded in history');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
