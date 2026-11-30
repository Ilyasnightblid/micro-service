import { randomUUID } from 'node:crypto';
import type { Caller } from '@shop/common/auth';
import { inTransaction, markProcessed, wasProcessed, type Pool } from '@shop/common/db';
import { AppError } from '@shop/common/errors';
import { addToOutbox, type Envelope } from '@shop/common/events';
import { callProvider } from './provider.ts';

type TxRow = {
  id: string;
  order_id: string;
  customer_id: string;
  type: 'CHARGE' | 'REFUND';
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  amount_cents: number;
  currency: string;
  attempts: number;
  failure_reason: string | null;
  created_at: Date;
};

type Log = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

/** Counters for the experiments (Prometheus in iteration 5): compensations_total = refunds actually issued. */
export const counters = { charges: 0, chargeFailures: 0, compensations: 0 };

/**
 * Every step below is idempotent (unique (order_id, type), conditional updates, provider Idempotency-Key = orderId),
 * so a redelivered or duplicated event can safely run it again. processed_events is written last, once the event
 * has had its full effect: a message that failed half way is retried, never skipped.
 */
export function createPayments(pool: Pool) {
  /** Refund a REFUND row still PENDING. Throws if the provider stays unavailable: the message is retried, then DLQ. */
  async function settlePendingRefund(orderId: string, correlationId: string, log: Log): Promise<void> {
    const { rows } = await pool.query<TxRow>("SELECT * FROM transactions WHERE order_id = $1 AND type = 'REFUND'", [orderId]);
    const refund = rows[0];
    if (!refund || refund.status !== 'PENDING') return;

    const result = await callProvider('refunds', orderId, refund.amount_cents, correlationId);
    if (result.outcome !== 'SUCCEEDED') {
      await pool.query('UPDATE transactions SET attempts = $2, updated_at = now() WHERE id = $1', [refund.id, result.attempts]);
      throw new Error(`refund of order ${orderId} not done: provider ${result.outcome}`);
    }
    await inTransaction(pool, async (client) => {
      const { rows: done } = await client.query<TxRow>(
        `UPDATE transactions SET status = 'SUCCEEDED', attempts = $2, provider_ref = $3, updated_at = now()
          WHERE id = $1 AND status = 'PENDING' RETURNING *`,
        [refund.id, result.attempts, result.providerRef],
      );
      if (!done[0]) return; // a concurrent delivery already recorded it
      await addToOutbox(client, 'PaymentRefunded', orderId, correlationId, { transactionId: refund.id, amountCents: refund.amount_cents });
      counters.compensations++;
      log.info({ orderId, correlationId, amountCents: refund.amount_cents }, 'compensation: order refunded');
    });
  }

  /** Insert the REFUND row for a succeeded charge (at most one per order thanks to UNIQUE (order_id, type)). */
  const insertRefund = `INSERT INTO transactions (id, order_id, customer_id, type, status, amount_cents, currency)
                        SELECT $2, order_id, customer_id, 'REFUND', 'PENDING', amount_cents, currency
                          FROM transactions WHERE id = $1
                        ON CONFLICT (order_id, type) DO NOTHING`;

  /** OrderCreated: charge the customer, publish PaymentSucceeded or PaymentFailed; refund at once if cancelled meanwhile. */
  async function onOrderCreated(event: Envelope, log: Log): Promise<void> {
    if (await wasProcessed(pool, event.eventId)) return log.info({ eventId: event.eventId }, 'duplicate event ignored');
    const p = event.payload as { customerId: string; totalCents: number; currency: string };
    const ctx = { orderId: event.orderId, correlationId: event.correlationId };

    const charge = await inTransaction(pool, async (client) => {
      const cancelled = await client.query('SELECT 1 FROM cancelled_orders WHERE order_id = $1', [event.orderId]);
      if (cancelled.rowCount === 1) {
        const existing = await client.query<TxRow>("SELECT * FROM transactions WHERE order_id = $1 AND type = 'CHARGE'", [event.orderId]);
        return existing.rows[0]; // never start a charge for a cancelled order (OrderCancelled arrived first)
      }
      await client.query(
        `INSERT INTO transactions (id, order_id, customer_id, type, status, amount_cents, currency)
         VALUES ($1, $2, $3, 'CHARGE', 'PENDING', $4, $5) ON CONFLICT (order_id, type) DO NOTHING`,
        [randomUUID(), event.orderId, p.customerId, p.totalCents, p.currency ?? 'EUR'],
      );
      const { rows } = await client.query<TxRow>("SELECT * FROM transactions WHERE order_id = $1 AND type = 'CHARGE'", [event.orderId]);
      return rows[0];
    });

    if (!charge) {
      log.info(ctx, 'order already cancelled: no charge');
    } else if (charge.status === 'PENDING') {
      const result = await callProvider('charges', event.orderId, charge.amount_cents, event.correlationId);
      await inTransaction(pool, async (client) => {
        const succeeded = result.outcome === 'SUCCEEDED';
        const failureReason = result.outcome === 'DECLINED' ? 'DECLINED' : result.outcome === 'UNAVAILABLE' ? 'PROVIDER_UNAVAILABLE' : null;
        // Locks the charge row: serialised with the OrderCancelled transaction (see onOrderCancelled).
        const { rows } = await client.query<TxRow>(
          `UPDATE transactions SET status = $2, attempts = $3, failure_reason = $4, provider_ref = $5, updated_at = now()
            WHERE id = $1 AND status = 'PENDING' RETURNING *`,
          [charge.id, succeeded ? 'SUCCEEDED' : 'FAILED', result.attempts, failureReason, 'providerRef' in result ? result.providerRef : null],
        );
        if (!rows[0]) return; // a concurrent delivery already recorded the result
        if (succeeded) {
          counters.charges++;
          await addToOutbox(client, 'PaymentSucceeded', event.orderId, event.correlationId, { transactionId: charge.id, amountCents: charge.amount_cents });
          // Cancelled while the charge was running: the money must go back (invariant I3).
          const cancelled = await client.query('SELECT 1 FROM cancelled_orders WHERE order_id = $1', [event.orderId]);
          if (cancelled.rowCount === 1) {
            await client.query(insertRefund, [charge.id, randomUUID()]);
            log.warn(ctx, 'charge succeeded after the cancellation: refunding');
          }
        } else {
          counters.chargeFailures++;
          await addToOutbox(client, 'PaymentFailed', event.orderId, event.correlationId, { reason: failureReason });
        }
        log.info({ ...ctx, outcome: result.outcome, attempts: result.attempts }, 'charge finished');
      });
    }

    await settlePendingRefund(event.orderId, event.correlationId, log);
    await pool.query('INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING', [event.eventId]);
  }

  /**
   * OrderCancelled: remember the cancellation, and refund if the charge succeeded.
   * Race with a charge in progress: this transaction locks the charge row (FOR UPDATE) after recording the
   * cancellation, and the charge transaction updates that row before reading cancelled_orders. Whatever the order,
   * exactly one of them sees both facts and creates the REFUND row (unique per order).
   */
  async function onOrderCancelled(event: Envelope, log: Log): Promise<void> {
    if (await wasProcessed(pool, event.eventId)) return log.info({ eventId: event.eventId }, 'duplicate event ignored');
    await inTransaction(pool, async (client) => {
      await client.query('INSERT INTO cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [event.orderId]);
      const { rows } = await client.query<TxRow>("SELECT * FROM transactions WHERE order_id = $1 AND type = 'CHARGE' FOR UPDATE", [event.orderId]);
      if (rows[0]?.status === 'SUCCEEDED') await client.query(insertRefund, [rows[0].id, randomUUID()]);
    });
    await settlePendingRefund(event.orderId, event.correlationId, log);
    await inTransaction(pool, (client) => markProcessed(client, event.eventId));
  }

  /** GET /api/v1/payments?orderId=: owner customer or admin; unknown order or outside scope -> 404. */
  async function listForOrder(orderId: string, caller: Caller) {
    const { rows } = await pool.query<TxRow>('SELECT * FROM transactions WHERE order_id = $1 ORDER BY created_at, type', [orderId]);
    if (rows.length === 0 || (caller.role === 'customer' && rows[0]!.customer_id !== caller.sub)) {
      throw new AppError(404, 'NOT_FOUND', 'No payment for this order');
    }
    return {
      items: rows.map((t) => ({
        transactionId: t.id,
        orderId: t.order_id,
        type: t.type,
        status: t.status,
        amountCents: t.amount_cents,
        currency: t.currency,
        attempts: Math.max(1, Math.min(3, t.attempts)),
        failureReason: t.failure_reason,
        createdAt: t.created_at.toISOString(),
      })),
    };
  }

  return { onOrderCreated, onOrderCancelled, listForOrder };
}
