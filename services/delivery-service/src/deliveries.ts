import { randomUUID } from 'node:crypto';
import type { Caller } from '@shop/common/auth';
import { RetryLaterError } from '@shop/common/consumer';
import { inTransaction, markProcessed, wasProcessed, type Pool } from '@shop/common/db';
import { AppError, isUniqueViolation } from '@shop/common/errors';
import { addToOutbox, type Envelope } from '@shop/common/events';
import { decide, type CourierAction, type DeliveryState } from './transitions.ts';

type DeliveryRow = {
  id: string;
  order_id: string;
  courier_id: string;
  state: DeliveryState;
  pickup_zone: string;
  delivery_address: { street: string; postalCode: string; city: string };
  assigned_at: Date;
  started_at: Date | null;
  ended_at: Date | null;
  failure_reason: string | null;
};
type CourierRow = { id: string; name: string; phone: string | null; status: 'FREE' | 'BUSY' | 'OFF' };
type Log = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

const toDelivery = (d: DeliveryRow) => ({
  deliveryId: d.id,
  orderId: d.order_id,
  courierId: d.courier_id,
  state: d.state,
  pickupZone: d.pickup_zone,
  deliveryAddress: d.delivery_address,
  assignedAt: d.assigned_at.toISOString(),
  startedAt: d.started_at?.toISOString() ?? null,
  endedAt: d.ended_at?.toISOString() ?? null,
  failureReason: d.failure_reason,
});
const toCourier = (c: CourierRow) => ({ courierId: c.id, name: c.name, ...(c.phone ? { phone: c.phone } : {}), status: c.status });

export function createDeliveries(pool: Pool) {
  /**
   * OrderReady: assign the FREE courier who has waited longest, in one transaction. Correct with 2 replicas:
   * SKIP LOCKED gives two concurrent assignments two different couriers, and the partial unique indexes reject a
   * second delivery for the same order or courier (invariant I1). No free courier: retried every 5 s, without limit
   * (a normal situation at peak, not a failure); the warning in the logs tells the admin.
   */
  async function onOrderReady(event: Envelope, log: Log): Promise<void> {
    if (await wasProcessed(pool, event.eventId)) return log.info({ eventId: event.eventId }, 'duplicate event ignored');
    const p = event.payload as { pickupZone: string; deliveryAddress: DeliveryRow['delivery_address'] };
    const ctx = { orderId: event.orderId, correlationId: event.correlationId };
    try {
      await inTransaction(pool, async (client) => {
        const cancelled = await client.query('SELECT 1 FROM cancelled_orders WHERE order_id = $1', [event.orderId]);
        const existing = await client.query("SELECT 1 FROM deliveries WHERE order_id = $1 AND state <> 'CANCELLED'", [event.orderId]);
        if (cancelled.rowCount === 1 || existing.rowCount === 1) {
          await markProcessed(client, event.eventId);
          log.info({ ...ctx, cancelled: cancelled.rowCount === 1 }, 'no assignment needed');
          return;
        }
        const { rows } = await client.query<{ id: string }>(
          `UPDATE couriers SET status = 'BUSY'
            WHERE id = (SELECT id FROM couriers WHERE status = 'FREE' ORDER BY free_since LIMIT 1 FOR UPDATE SKIP LOCKED)
            RETURNING id`,
        );
        const courierId = rows[0]?.id;
        if (!courierId) throw new RetryLaterError('no free courier');
        const deliveryId = randomUUID();
        await client.query(
          `INSERT INTO deliveries (id, order_id, courier_id, state, pickup_zone, delivery_address)
           VALUES ($1, $2, $3, 'ASSIGNED', $4, $5)`,
          [deliveryId, event.orderId, courierId, p.pickupZone, p.deliveryAddress],
        );
        await addToOutbox(client, 'CourierAssigned', event.orderId, event.correlationId, { deliveryId, courierId });
        await markProcessed(client, event.eventId);
        log.info({ ...ctx, courierId, deliveryId }, 'courier assigned');
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Another replica assigned this order (or this event) at the same moment: everything was rolled back.
      log.info(ctx, 'order already assigned by a concurrent consumer');
    }
  }

  /** OrderCancelled: remember it; an ASSIGNED delivery is cancelled and its courier freed. IN_DELIVERY: nothing. */
  async function onOrderCancelled(event: Envelope, log: Log): Promise<void> {
    await inTransaction(pool, async (client) => {
      if (!(await markProcessed(client, event.eventId))) return log.info({ eventId: event.eventId }, 'duplicate event ignored');
      await client.query('INSERT INTO cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [event.orderId]);
      const { rows } = await client.query<{ courier_id: string }>(
        "UPDATE deliveries SET state = 'CANCELLED', ended_at = now() WHERE order_id = $1 AND state = 'ASSIGNED' RETURNING courier_id",
        [event.orderId],
      );
      if (rows[0]) {
        await client.query("UPDATE couriers SET status = 'FREE', free_since = now() WHERE id = $1 AND status = 'BUSY'", [rows[0].courier_id]);
        log.info({ orderId: event.orderId, correlationId: event.correlationId, courierId: rows[0].courier_id }, 'delivery cancelled, courier freed');
      }
    });
  }

  /** A courier sees only the deliveries assigned to them (404 otherwise); staff and admin see all. */
  async function loadVisible(deliveryId: string, caller: Caller): Promise<DeliveryRow> {
    const { rows } = await pool.query<DeliveryRow>('SELECT * FROM deliveries WHERE id = $1', [deliveryId]);
    const d = rows[0];
    if (!d || (caller.role === 'courier' && d.courier_id !== caller.sub)) throw new AppError(404, 'NOT_FOUND', 'Delivery not found');
    return d;
  }

  async function getDelivery(deliveryId: string, caller: Caller) {
    return toDelivery(await loadVisible(deliveryId, caller));
  }

  async function listMine(caller: Caller, query: { state?: DeliveryState; page: number; size: number }) {
    const params: unknown[] = [caller.sub];
    let where = 'WHERE courier_id = $1';
    if (query.state) {
      params.push(query.state);
      where += ' AND state = $2';
    }
    const [items, count] = await Promise.all([
      pool.query<DeliveryRow>(
        `SELECT * FROM deliveries ${where} ORDER BY assigned_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, query.size, query.page * query.size],
      ),
      pool.query<{ total: string }>(`SELECT count(*) AS total FROM deliveries ${where}`, params),
    ]);
    return { items: items.rows.map(toDelivery), page: query.page, size: query.size, totalItems: Number(count.rows[0]!.total) };
  }

  /** start / end / problem by the assigned courier: conditional update on the state, event in the outbox. */
  async function act(deliveryId: string, action: CourierAction, caller: Caller, reason: string | undefined, correlationId: string) {
    const current = await loadVisible(deliveryId, caller);
    const decision = decide(current.state, action);
    if (decision.kind === 'alreadyApplied') return toDelivery(current);
    if (decision.kind === 'refused') throw new AppError(409, 'INVALID_TRANSITION', `Cannot ${action} a delivery in state ${current.state}`);

    const updated = await inTransaction(pool, async (client) => {
      const { rows } = await client.query<DeliveryRow>(
        `UPDATE deliveries SET state = $3,
                started_at = CASE WHEN $3 = 'IN_DELIVERY' THEN now() ELSE started_at END,
                ended_at = CASE WHEN $3 IN ('DELIVERED', 'FAILED') THEN now() ELSE ended_at END,
                failure_reason = COALESCE($4, failure_reason)
          WHERE id = $1 AND state = $2 RETURNING *`,
        [deliveryId, decision.from, decision.to, action === 'problem' ? reason : null],
      );
      const d = rows[0];
      if (!d) return undefined; // concurrent change (cancelled by the admin, or a double click)
      if (decision.freesCourier) {
        await client.query("UPDATE couriers SET status = 'FREE', free_since = now() WHERE id = $1", [d.courier_id]);
      }
      const payload: Record<string, unknown> = { deliveryId };
      if (decision.event === 'DeliveryCompleted') payload.completedAt = d.ended_at!.toISOString();
      if (decision.event === 'DeliveryFailed') payload.reason = reason;
      await addToOutbox(client, decision.event, d.order_id, correlationId, payload);
      return d;
    });
    if (updated) return toDelivery(updated);
    const now = await loadVisible(deliveryId, caller);
    if (decide(now.state, action).kind === 'alreadyApplied') return toDelivery(now);
    throw new AppError(409, 'INVALID_TRANSITION', `Cannot ${action} a delivery in state ${now.state}`);
  }

  async function listCouriers(query: { page: number; size: number }) {
    const [items, count] = await Promise.all([
      pool.query<CourierRow>('SELECT * FROM couriers ORDER BY name, id LIMIT $1 OFFSET $2', [query.size, query.page * query.size]),
      pool.query<{ total: string }>('SELECT count(*) AS total FROM couriers'),
    ]);
    return { items: items.rows.map(toCourier), page: query.page, size: query.size, totalItems: Number(count.rows[0]!.total) };
  }

  async function registerCourier(input: { courierId: string; name: string; phone?: string }) {
    try {
      const { rows } = await pool.query<CourierRow>(
        "INSERT INTO couriers (id, name, phone, status) VALUES ($1, $2, $3, 'FREE') RETURNING *",
        [input.courierId, input.name, input.phone ?? null],
      );
      return toCourier(rows[0]!);
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppError(409, 'COURIER_EXISTS', 'This courier is already registered');
      throw err;
    }
  }

  return { onOrderReady, onOrderCancelled, getDelivery, listMine, act, listCouriers, registerCourier };
}
