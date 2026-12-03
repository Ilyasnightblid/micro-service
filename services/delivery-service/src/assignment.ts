/**
 * Automatic courier assignment (ADR-03, invariant I1).
 *
 * assignWaitingOrders() runs inside the caller's transaction: it takes the oldest waiting order and a FREE
 * courier, both with FOR UPDATE SKIP LOCKED (so two delivery replicas never take the same order or the same
 * courier), creates the delivery and writes CourierAssigned to the outbox. It repeats while an order waits
 * and a courier is free. The partial unique indexes on deliveries (one active delivery per order and per
 * courier) back this up at the database level.
 */

import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { buildEvent, writeOutbox } from '@shop/common';

interface PendingRow {
  order_id: string;
  pickup_zone: string;
  delivery_address: unknown;
  correlation_id: string;
}

/**
 * Assign free couriers to waiting orders, oldest order first. Returns the number of assignments made;
 * the caller counts them in courier_assignments_total once its transaction is committed.
 */
export async function assignWaitingOrders(client: pg.PoolClient, log: FastifyBaseLogger): Promise<number> {
  let made = 0;
  for (;;) {
    const { rows: [order] } = await client.query<PendingRow>(
      'SELECT * FROM pending_assignments ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED',
    );
    if (!order) break;

    // A repeated OrderReady for an order that already has its delivery: nothing to assign.
    const { rowCount: active } = await client.query(
      `SELECT 1 FROM deliveries WHERE order_id = $1 AND state <> 'CANCELLED'`,
      [order.order_id],
    );
    if (active) {
      await client.query('DELETE FROM pending_assignments WHERE order_id = $1', [order.order_id]);
      continue;
    }

    const { rows: [courier] } = await client.query<{ id: string }>(
      `UPDATE couriers SET status = 'BUSY'
        WHERE id = (SELECT id FROM couriers WHERE status = 'FREE' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id`,
    );
    if (!courier) break; // the order keeps waiting until a courier is free

    const { rows: [delivery] } = await client.query<{ id: string }>(
      `INSERT INTO deliveries (order_id, courier_id, pickup_zone, delivery_address)
       VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
      [order.order_id, courier.id, order.pickup_zone, JSON.stringify(order.delivery_address)],
    );
    await client.query('DELETE FROM pending_assignments WHERE order_id = $1', [order.order_id]);
    await writeOutbox(client, buildEvent('CourierAssigned', order.order_id, order.correlation_id, {
      deliveryId: delivery.id,
      courierId: courier.id,
    }));
    made += 1;
    log.info({ orderId: order.order_id, deliveryId: delivery.id, courierId: courier.id, correlationId: order.correlation_id }, 'Courier assigned');
  }
  return made;
}

/**
 * Periodic safety net: assign waiting orders in a transaction of its own. Needed because a courier freed
 * by one replica while another replica held the waiting order's lock would otherwise wait for the next event.
 */
export async function runAssignmentSweep(pool: pg.Pool, log: FastifyBaseLogger): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const made = await assignWaitingOrders(client, log);
    await client.query('COMMIT');
    return made;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
