/**
 * Events consumed by the payment-service (queue payment.events).
 *
 * OrderCreated  -> charge the provider, then publish PaymentSucceeded or PaymentFailed.
 * OrderCancelled -> if the charge succeeded, refund it and publish PaymentRefunded (rule R4, invariant I3).
 *
 * The provider call cannot be inside a database transaction, so each step is idempotent and the eventId
 * is marked as processed only at the very end: if the service crashes or the provider fails half-way,
 * the redelivered message resumes where it stopped (PENDING charge called again with the same
 * Idempotency-Key, refund retried) instead of being dropped as a duplicate.
 * Steps touching the same order are serialised with a transaction-level advisory lock, so a cancellation
 * racing with a charge always ends with exactly one refund.
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { buildEvent, writeOutbox, type EventEnvelope } from '@shop/common';
import { charge, refund } from './provider-client.js';
import { payments, compensations } from './metrics.js';

export const PAYMENT_BINDINGS = ['order.created', 'order.cancelled'];

/** Advisory lock namespace of this service (two-key form, separate from the migration lock). */
const ORDER_LOCK = 'SELECT pg_advisory_xact_lock(1001, hashtext($1))';

interface TxRow {
  id: string;
  order_id: string;
  customer_id: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  amount_cents: number;
  currency: string;
}

type Log = FastifyBaseLogger;

export async function handlePaymentEvent(event: EventEnvelope, pool: pg.Pool, logger: Log): Promise<void> {
  const log = logger.child({ correlationId: event.correlationId, orderId: event.orderId, eventType: event.type });
  if (event.type === 'OrderCreated') await handleOrderCreated(event, pool, log);
  else if (event.type === 'OrderCancelled') await handleOrderCancelled(event, pool, log);
  else log.warn('Unexpected event type, acknowledged');
  await pool.query('INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING', [event.eventId]);
}

/** Run `fn` in a transaction holding the order's advisory lock. */
async function withOrderLock<T>(pool: pg.Pool, orderId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(ORDER_LOCK, [orderId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function isCancelled(db: pg.Pool | pg.PoolClient, orderId: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM cancelled_orders WHERE order_id = $1', [orderId]);
  return (rowCount ?? 0) > 0;
}

async function handleOrderCreated(event: EventEnvelope, pool: pg.Pool, log: Log): Promise<void> {
  const { orderId, correlationId, payload } = event;
  const amountCents = Number(payload.totalCents);
  const currency = String(payload.currency ?? 'EUR');

  // 1. Record the charge as PENDING, unless the order was cancelled before being charged.
  const charged = await withOrderLock(pool, orderId, async (client) => {
    if (await isCancelled(client, orderId)) return null;
    await client.query(
      `INSERT INTO transactions (order_id, customer_id, type, status, amount_cents, currency)
       VALUES ($1, $2, 'CHARGE', 'PENDING', $3, $4)
       ON CONFLICT (order_id, type) DO NOTHING`,
      [orderId, String(payload.customerId), amountCents, currency],
    );
    const { rows: [tx] } = await client.query<TxRow>(
      `SELECT * FROM transactions WHERE order_id = $1 AND type = 'CHARGE'`,
      [orderId],
    );
    return tx;
  });
  if (!charged) {
    log.info('Order cancelled before payment, no charge');
    return;
  }

  // 2. Call the provider (same Idempotency-Key on every attempt, so a resumed call never charges twice).
  let tx = charged;
  if (tx.status === 'PENDING') {
    const result = await charge(orderId, amountCents, currency);
    tx = await withOrderLock(pool, orderId, async (client) => {
      const { rows: [updated] } = await client.query<TxRow>(
        `UPDATE transactions
            SET status = $2, provider_ref = $3, failure_reason = $4, attempts = $5
          WHERE id = $1 AND status = 'PENDING'
          RETURNING *`,
        [tx.id, result.ok ? 'SUCCEEDED' : 'FAILED', result.ok ? result.providerRef : null,
          result.ok ? null : result.reason, result.attempts],
      );
      if (!updated) {
        // Finished meanwhile by a concurrent copy of this message.
        const { rows: [current] } = await client.query<TxRow>('SELECT * FROM transactions WHERE id = $1', [tx.id]);
        return current;
      }
      // The order cancelled meanwhile gets no PaymentSucceeded/PaymentFailed: it is final already.
      if (!(await isCancelled(client, orderId))) {
        await writeOutbox(client, result.ok
          ? buildEvent('PaymentSucceeded', orderId, correlationId, { transactionId: tx.id, amountCents })
          : buildEvent('PaymentFailed', orderId, correlationId, { reason: result.reason }));
      }
      payments.inc({ type: 'CHARGE', status: updated.status });
      log.info({ status: updated.status, attempts: result.attempts, reason: result.ok ? undefined : result.reason }, 'Charge finished');
      return updated;
    });
  }

  // 3. A charge that succeeded after the order was cancelled is refunded at once (invariant I3).
  if (tx.status === 'SUCCEEDED' && (await isCancelled(pool, orderId))) {
    log.info('Order cancelled while it was being charged: refunding');
    await refundOrder(tx, correlationId, pool, log);
  }
}

async function handleOrderCancelled(event: EventEnvelope, pool: pg.Pool, log: Log): Promise<void> {
  const tx = await withOrderLock(pool, event.orderId, async (client) => {
    await client.query('INSERT INTO cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [event.orderId]);
    const { rows: [row] } = await client.query<TxRow>(
      `SELECT * FROM transactions WHERE order_id = $1 AND type = 'CHARGE'`,
      [event.orderId],
    );
    return row;
  });
  if (tx?.status === 'SUCCEEDED') {
    await refundOrder(tx, event.correlationId, pool, log);
  } else {
    // PENDING: the charge in progress sees the cancellation and refunds itself if it succeeds.
    log.info({ chargeStatus: tx?.status ?? 'none' }, 'Nothing to refund now');
  }
}

/**
 * Refund a succeeded charge, exactly once: one REFUND row per order (UNIQUE(order_id, type)) and the
 * provider is idempotent by orderId. A provider failure throws, so the message is retried (3 attempts),
 * then dead-lettered for the admin to replay.
 */
async function refundOrder(chargeTx: TxRow, correlationId: string, pool: pg.Pool, log: Log): Promise<void> {
  const { order_id: orderId, amount_cents: amountCents, currency } = chargeTx;
  await pool.query(
    `INSERT INTO transactions (order_id, customer_id, type, status, amount_cents, currency)
     VALUES ($1, $2, 'REFUND', 'PENDING', $3, $4)
     ON CONFLICT (order_id, type) DO NOTHING`,
    [orderId, chargeTx.customer_id, amountCents, currency],
  );
  const { rows: [refundTx] } = await pool.query<TxRow>(
    `SELECT * FROM transactions WHERE order_id = $1 AND type = 'REFUND'`,
    [orderId],
  );
  if (refundTx.status === 'SUCCEEDED') {
    log.info('Refund already done');
    return;
  }

  const result = await refund(orderId, amountCents, currency);
  if (!result.ok) {
    await pool.query(
      `UPDATE transactions SET status = 'FAILED', failure_reason = 'PROVIDER_UNAVAILABLE', attempts = $2
        WHERE id = $1 AND status <> 'SUCCEEDED'`,
      [refundTx.id, result.attempts],
    );
    payments.inc({ type: 'REFUND', status: 'FAILED' });
    throw new Error('Refund failed: provider unavailable');
  }

  await withOrderLock(pool, orderId, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE transactions SET status = 'SUCCEEDED', provider_ref = $2, failure_reason = NULL, attempts = $3
        WHERE id = $1 AND status <> 'SUCCEEDED'`,
      [refundTx.id, result.providerRef, result.attempts],
    );
    if (rowCount === 0) return; // completed meanwhile by a concurrent handler
    await writeOutbox(client, buildEvent('PaymentRefunded', orderId, correlationId, { transactionId: refundTx.id, amountCents }));
    payments.inc({ type: 'REFUND', status: 'SUCCEEDED' });
    compensations.inc();
    log.info({ attempts: result.attempts }, 'Refund succeeded');
  });
}
