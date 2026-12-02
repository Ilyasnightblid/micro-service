/**
 * Event handlers for payment-service.
 * OrderCreated → charge the provider, publish PaymentSucceeded or PaymentFailed.
 * OrderCancelled → record cancellation; if charge succeeded, refund and publish PaymentRefunded.
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { EventEnvelope } from './messaging.js';
import { charge, refund } from './provider-client.js';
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

export async function handlePaymentEvent(
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  switch (event.type) {
    case 'OrderCreated':
      await handleOrderCreated(event, pool, logger);
      break;
    case 'OrderCancelled':
      await handleOrderCancelled(event, pool, logger);
      break;
    default:
      logger.warn({ type: event.type }, 'Unknown event type, acking');
  }
}

async function handleOrderCreated(
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  const { orderId, correlationId, payload } = event;
  const customerId = payload.customerId as string;
  const totalCents = payload.totalCents as number;
  const currency = (payload.currency as string) ?? 'EUR';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Dedup.
    await client.query('INSERT INTO processed_events (event_id) VALUES ($1)', [event.eventId]);

    // Check if the order was already cancelled (OrderCancelled arrived first).
    const { rows: [cancelled] } = await client.query(
      'SELECT 1 FROM cancelled_orders WHERE order_id = $1',
      [orderId],
    );
    if (cancelled) {
      logger.info({ orderId }, 'Order already cancelled, skipping charge');
      await client.query('COMMIT');
      return;
    }

    // Check idempotency: transaction already exists for this order.
    const { rows: [existing] } = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM transactions WHERE order_id = $1 AND type = 'CHARGE'`,
      [orderId],
    );
    if (existing) {
      logger.info({ orderId, status: existing.status }, 'Charge already exists, skipping');
      await client.query('COMMIT');
      return;
    }

    // Insert a PENDING charge.
    const txId = randomUUID();
    await client.query(
      `INSERT INTO transactions (id, order_id, customer_id, type, status, amount_cents, currency)
       VALUES ($1, $2, $3, 'CHARGE', 'PENDING', $4, $5)`,
      [txId, orderId, customerId, totalCents, currency],
    );
    await client.query('COMMIT');

    // Call the provider (outside the transaction — it's an external call).
    const result = await charge(orderId, totalCents, currency);

    // Start a new transaction for the result.
    await client.query('BEGIN');

    if (result.ok) {
      await client.query(
        `UPDATE transactions SET status = 'SUCCEEDED', provider_ref = $2 WHERE id = $1`,
        [txId, result.result.providerRef],
      );

      // Check if order was cancelled while we were charging.
      const { rows: [cancelledNow] } = await client.query(
        'SELECT 1 FROM cancelled_orders WHERE order_id = $1',
        [orderId],
      );

      if (cancelledNow) {
        // Charge succeeded but order was cancelled: refund immediately (invariant I3).
        await client.query('COMMIT');
        logger.info({ orderId }, 'Order cancelled during charge, refunding immediately');
        await refundOrder(orderId, totalCents, currency, correlationId, customerId, pool, logger);
        return;
      }

      // Publish PaymentSucceeded.
      const { eventId, envelope } = buildEnvelope('PaymentSucceeded', orderId, correlationId, {
        transactionId: txId,
        amountCents: totalCents,
      });
      await client.query(
        'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
        [eventId, 'PaymentSucceeded', 'payment.succeeded', JSON.stringify(envelope)],
      );
      await client.query('COMMIT');
      logger.info({ orderId, transactionId: txId }, 'Charge succeeded, PaymentSucceeded queued');
    } else {
      const failureReason = result.reason;
      await client.query(
        `UPDATE transactions SET status = 'FAILED', failure_reason = $2 WHERE id = $1`,
        [txId, failureReason],
      );

      // Publish PaymentFailed.
      const { eventId, envelope } = buildEnvelope('PaymentFailed', orderId, correlationId, {
        reason: failureReason,
      });
      await client.query(
        'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
        [eventId, 'PaymentFailed', 'payment.failed', JSON.stringify(envelope)],
      );
      await client.query('COMMIT');
      logger.info({ orderId, reason: failureReason }, 'Charge failed, PaymentFailed queued');
    }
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
  const { orderId, correlationId } = event;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO processed_events (event_id) VALUES ($1)', [event.eventId]);

    // Record the cancellation (idempotent by PK).
    await client.query(
      'INSERT INTO cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [orderId],
    );

    // Check if a charge succeeded.
    const { rows: [tx] } = await client.query<{
      amount_cents: number;
      currency: string;
      customer_id: string;
    }>(
      `SELECT amount_cents, currency, customer_id FROM transactions
        WHERE order_id = $1 AND type = 'CHARGE' AND status = 'SUCCEEDED'`,
      [orderId],
    );
    await client.query('COMMIT');

    if (tx) {
      // Refund (invariant I3: exactly one refund per cancelled paid order).
      await refundOrder(orderId, tx.amount_cents, tx.currency, correlationId, tx.customer_id, pool, logger);
    } else {
      logger.info({ orderId }, 'OrderCancelled: no succeeded charge, nothing to refund');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function refundOrder(
  orderId: string,
  amountCents: number,
  currency: string,
  correlationId: string,
  customerId: string,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): Promise<void> {
  // Check if a refund already exists (idempotent).
  const { rows: [existingRefund] } = await pool.query(
    `SELECT 1 FROM transactions WHERE order_id = $1 AND type = 'REFUND'`,
    [orderId],
  );
  if (existingRefund) {
    logger.info({ orderId }, 'Refund already exists, skipping');
    return;
  }

  const refundTxId = randomUUID();
  await pool.query(
    `INSERT INTO transactions (id, order_id, customer_id, type, status, amount_cents, currency)
     VALUES ($1, $2, $3, 'REFUND', 'PENDING', $4, $5)`,
    [refundTxId, orderId, customerId, amountCents, currency],
  );

  const result = await refund(orderId, amountCents, currency);

  if (result.ok) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE transactions SET status = 'SUCCEEDED', provider_ref = $2 WHERE id = $1`,
        [refundTxId, result.result.providerRef],
      );
      const { eventId, envelope } = buildEnvelope('PaymentRefunded', orderId, correlationId, {
        transactionId: refundTxId,
        amountCents,
      });
      await client.query(
        'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
        [eventId, 'PaymentRefunded', 'payment.refunded', JSON.stringify(envelope)],
      );
      await client.query('COMMIT');
      logger.info({ orderId, refundTxId }, 'Refund succeeded, PaymentRefunded queued');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } else {
    await pool.query(
      `UPDATE transactions SET status = 'FAILED', failure_reason = 'PROVIDER_UNAVAILABLE' WHERE id = $1`,
      [refundTxId],
    );
    // Throw to trigger retry via the message broker.
    throw new Error(`Refund failed for order ${orderId}: provider unavailable`);
  }
}
