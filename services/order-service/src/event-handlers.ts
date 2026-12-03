/**
 * Events consumed by the order-service (queue order.events). The order-service is the only owner of the
 * order state (ADR-01): each event is applied only if it is a valid transition from the current state.
 * A late or repeated event (e.g. CourierAssigned on a CANCELLED order) is acknowledged, logged and counted
 * as stale without changing anything. PaymentRefunded only adds a history row.
 * Dedup (processed_events), state change, history and outbox are written in one transaction.
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { buildEvent, writeOutbox, type EventEnvelope } from '@shop/common';
import { nextState, type TransitionAction } from './state-machine.js';
import type { OrderState, CancellationReason } from './types.js';
import { orderTransitions, ordersCancelled, staleEvents, propagationDelay } from './metrics.js';

/** Event type -> state machine action. */
const EVENT_ACTION: Record<string, TransitionAction> = {
  PaymentSucceeded: 'payment_succeeded',
  PaymentFailed: 'payment_failed',
  CourierAssigned: 'courier_assigned',
  DeliveryStarted: 'delivery_started',
  DeliveryCompleted: 'delivery_completed',
  DeliveryFailed: 'delivery_failed',
};

/** Routing keys bound to order.events. */
export const ORDER_BINDINGS = [
  'payment.succeeded',
  'payment.failed',
  'payment.refunded',
  'courier.assigned',
  'delivery.started',
  'delivery.completed',
  'delivery.failed',
];

export async function handleOrderEvent(event: EventEnvelope, pool: pg.Pool, logger: FastifyBaseLogger): Promise<void> {
  const log = logger.child({ correlationId: event.correlationId, orderId: event.orderId, eventType: event.type });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Dedup inside the transaction: a concurrent copy of the same event waits here, then finds it processed.
    const { rowCount: firstTime } = await client.query(
      'INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [event.eventId],
    );
    if (!firstTime) {
      await client.query('ROLLBACK');
      log.info('Duplicate event ignored');
      return;
    }

    // Lock the order: an HTTP transition racing with this event loses its conditional update and gets 409.
    const { rows: [order] } = await client.query<{ id: string; state: OrderState; version: number }>(
      'SELECT id, state, version FROM orders WHERE id = $1 FOR UPDATE',
      [event.orderId],
    );
    if (!order) {
      await client.query('COMMIT');
      staleEvents.inc({ type: event.type });
      log.warn('stale_event: unknown order');
      return;
    }

    if (event.type === 'PaymentRefunded') {
      await client.query(
        `INSERT INTO order_history (order_id, state, "by", reason) VALUES ($1, $2, 'payment-service', 'PaymentRefunded')`,
        [order.id, order.state],
      );
      await client.query('COMMIT');
      log.info('Refund recorded in the order history');
      return;
    }

    const action = EVENT_ACTION[event.type];
    const result = action ? nextState(order.state, action, 'admin') : null;
    if (!result?.allowed) {
      await client.query('COMMIT');
      staleEvents.inc({ type: event.type });
      log.info({ state: order.state }, 'stale_event: transition not allowed from the current state, acknowledged');
      return;
    }

    const reason: CancellationReason | null = result.nextState === 'CANCELLED' ? 'PAYMENT_FAILED' : null;
    await client.query(
      `UPDATE orders
          SET state = $1, version = version + 1, updated_at = now(),
              cancellation_reason = COALESCE($3, cancellation_reason)
        WHERE id = $2`,
      [result.nextState, order.id, reason],
    );
    await client.query(
      'INSERT INTO order_history (order_id, state, "by", reason) VALUES ($1, $2, $3, $4)',
      [order.id, result.nextState, sourceOf(event.type), reason ?? event.type],
    );
    if (result.eventType) {
      await writeOutbox(client, buildEvent(result.eventType, order.id, event.correlationId, {
        reason,
        previousState: order.state,
      }));
    }
    await client.query('COMMIT');

    orderTransitions.inc({ from: order.state, to: result.nextState, source: 'event' });
    if (reason) ordersCancelled.inc({ reason });
    const delaySeconds = (Date.now() - Date.parse(event.occurredAt)) / 1000;
    if (Number.isFinite(delaySeconds)) propagationDelay.observe({ type: event.type }, Math.max(0, delaySeconds));
    log.info({ from: order.state, to: result.nextState }, 'Transition applied');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Service that produced an event type (written as `by` in the history). */
function sourceOf(type: string): string {
  return type.startsWith('Payment') ? 'payment-service' : 'delivery-service';
}
