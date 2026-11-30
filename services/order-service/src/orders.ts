import { createHash } from 'node:crypto';
import type { Caller } from '@shop/common/auth';
import { markProcessed, type Pool, type PoolClient } from '@shop/common/db';
import { AppError } from '@shop/common/errors';
import { addToOutbox, routingKey, type Envelope } from '@shop/common/events';
import { reserveStock } from './catalog.ts';
import { inTransaction, pool } from './db.ts';
import {
  nextState,
  type Action,
  type CancellationReason,
  type OrderState,
  type TransitionErrorCode,
  type TransitionResult,
} from './stateMachine.ts';

export type Address = { street: string; postalCode: string; city: string };
export type CreateOrderInput = { lines: { variantId: string; quantity: number }[]; deliveryAddress: Address };

type OrderRow = {
  id: string;
  customer_id: string;
  state: OrderState;
  version: number;
  total_cents: number;
  currency: string;
  delivery_address: Address;
  cancellation_reason: CancellationReason | null;
  request_hash: string;
  created_at: Date;
  updated_at: Date;
};

const PICKUP_ZONE = process.env.PICKUP_ZONE ?? 'Shop back door';

const REFUSAL_MESSAGES: Record<TransitionErrorCode, string> = {
  INVALID_TRANSITION: 'This action is not allowed in the current state of the order',
  ORDER_ALREADY_ASSIGNED: 'A courier is already assigned; contact the shop.',
  ORDER_IN_DELIVERY: 'The order is in delivery and can no longer be cancelled',
};

/** Counters for the experiments (exposed as Prometheus metrics in iteration 5). */
export const counters = { staleEvents: 0, duplicateEvents: 0 };

// ---------- Mapping to the contract ----------

export function toSummary(row: OrderRow) {
  return {
    orderId: row.id,
    state: row.state,
    totalCents: row.total_cents,
    currency: row.currency,
    version: row.version,
    createdAt: row.created_at.toISOString(),
  };
}

async function toOrder(row: OrderRow, db: Pool | PoolClient = pool) {
  const [lines, history] = await Promise.all([
    db.query<{ variantId: string; quantity: number; unitPriceCents: number }>(
      `SELECT variant_id AS "variantId", quantity, unit_price_cents AS "unitPriceCents"
         FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
      [row.id],
    ),
    db.query<{ state: OrderState; at: Date; by: string; reason: string | null }>(
      'SELECT state, at, by, reason FROM order_history WHERE order_id = $1 ORDER BY id',
      [row.id],
    ),
  ]);
  return {
    ...toSummary(row),
    customerId: row.customer_id,
    lines: lines.rows,
    deliveryAddress: row.delivery_address,
    cancellationReason: row.cancellation_reason,
    history: history.rows.map((h) => ({ state: h.state, at: h.at.toISOString(), by: h.by, ...(h.reason ? { reason: h.reason } : {}) })),
    updatedAt: row.updated_at.toISOString(),
  };
}

// ---------- Creation ----------

/**
 * Deterministic order id from (customer, Idempotency-Key): two concurrent requests with the same key reserve stock
 * for the same orderId, and the catalog reservation is idempotent by orderId, so no stock is reserved twice.
 */
function orderIdFor(customerId: string, idempotencyKey: string): string {
  const b = createHash('sha256').update(`${customerId}:${idempotencyKey}`).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80; // UUID version 8 (custom)
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 9562 variant
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Hash of the normalised body, so the same order sent with another key order still matches. */
function requestHash(input: CreateOrderInput): string {
  const normalised = {
    lines: input.lines.map((l) => [l.variantId, l.quantity]),
    deliveryAddress: [input.deliveryAddress.street, input.deliveryAddress.postalCode, input.deliveryAddress.city],
  };
  return createHash('sha256').update(JSON.stringify(normalised)).digest('hex');
}

async function findByKey(customerId: string, idempotencyKey: string): Promise<OrderRow | undefined> {
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [
    customerId,
    idempotencyKey,
  ]);
  return rows[0];
}

function replay(existing: OrderRow, hash: string) {
  if (existing.request_hash !== hash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different body');
  }
  return toSummary(existing);
}

export async function createOrder(caller: Caller, idempotencyKey: string, input: CreateOrderInput, correlationId: string) {
  const hash = requestHash(input);
  const existing = await findByKey(caller.sub, idempotencyKey);
  if (existing) return replay(existing, hash);

  const orderId = orderIdFor(caller.sub, idempotencyKey);
  // Prices and total come from the reservation, never from the client.
  const reservation = await reserveStock(orderId, input.lines, correlationId);

  const created = await inTransaction(async (client) => {
    const { rows } = await client.query<OrderRow>(
      `INSERT INTO orders (id, customer_id, state, total_cents, currency, delivery_address, idempotency_key, request_hash)
       VALUES ($1, $2, 'PENDING_PAYMENT', $3, 'EUR', $4, $5, $6)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [orderId, caller.sub, reservation.totalCents, input.deliveryAddress, idempotencyKey, hash],
    );
    const row = rows[0];
    if (!row) return undefined; // a concurrent request with the same key won the race
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, variant_id, quantity, unit_price_cents)
       SELECT $1, n, v, q, p FROM unnest($2::text[], $3::int[], $4::int[]) WITH ORDINALITY AS t(v, q, p, n)`,
      [
        orderId,
        reservation.lines.map((l) => l.variantId),
        reservation.lines.map((l) => l.quantity),
        reservation.lines.map((l) => l.unitPriceCents),
      ],
    );
    await client.query("INSERT INTO order_history (order_id, state, by) VALUES ($1, 'PENDING_PAYMENT', $2)", [orderId, caller.sub]);
    await addToOutbox(client, 'OrderCreated', orderId, correlationId, {
      customerId: caller.sub,
      totalCents: row.total_cents,
      currency: row.currency,
    });
    return row;
  });

  if (created) return toSummary(created);
  const winner = await findByKey(caller.sub, idempotencyKey);
  if (!winner) throw new Error(`order ${orderId} conflicted but was not found`);
  return replay(winner, hash);
}

// ---------- Reads ----------

/** The order if the caller may see it; customers only see their own orders (404 otherwise, existence not revealed). */
async function loadVisible(orderId: string, caller: Caller): Promise<OrderRow> {
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const row = rows[0];
  if (!row || (caller.role === 'customer' && row.customer_id !== caller.sub)) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }
  return row;
}

export async function getOrder(orderId: string, caller: Caller) {
  return toOrder(await loadVisible(orderId, caller));
}

export async function listOrders(caller: Caller, query: { status?: OrderState; page: number; size: number }) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (caller.role === 'customer') {
    params.push(caller.sub);
    where.push(`customer_id = $${params.length}`);
  }
  if (query.status) {
    params.push(query.status);
    where.push(`state = $${params.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [items, count] = await Promise.all([
    pool.query<OrderRow>(
      `SELECT * FROM orders ${whereSql} ORDER BY created_at DESC, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.size, query.page * query.size],
    ),
    pool.query<{ total: string }>(`SELECT count(*) AS total FROM orders ${whereSql}`, params),
  ]);
  return { items: items.rows.map(toSummary), page: query.page, size: query.size, totalItems: Number(count.rows[0]!.total) };
}

// ---------- Transitions ----------

/**
 * Apply an accepted decision inside `client`'s transaction: conditional UPDATE on state + version, history row,
 * outbox event. Returns undefined if a concurrent transition changed the order first (0 rows updated).
 */
async function applyDecision(
  client: PoolClient,
  current: OrderRow,
  decision: Extract<TransitionResult, { kind: 'apply' }>,
  by: string,
  reasonText: string | undefined,
  correlationId: string,
): Promise<OrderRow | undefined> {
  const { rows } = await client.query<OrderRow>(
    `UPDATE orders SET state = $4, version = version + 1, updated_at = now(),
            cancellation_reason = COALESCE($5, cancellation_reason)
      WHERE id = $1 AND state = $2 AND version = $3
      RETURNING *`,
    [current.id, current.state, current.version, decision.to, decision.cancellationReason ?? null],
  );
  const row = rows[0];
  if (!row) return undefined;
  await client.query('INSERT INTO order_history (order_id, state, by, reason) VALUES ($1, $2, $3, $4)', [
    current.id,
    decision.to,
    by,
    reasonText ?? decision.cancellationReason ?? null,
  ]);
  if (decision.to === 'CANCELLED') {
    await addToOutbox(client, 'OrderCancelled', current.id, correlationId, {
      reason: decision.cancellationReason,
      previousState: current.state,
    });
  } else if (decision.to === 'ACCEPTED') {
    await addToOutbox(client, 'OrderAccepted', current.id, correlationId, { staffId: by });
  } else if (decision.to === 'READY_FOR_PICKUP') {
    await addToOutbox(client, 'OrderReady', current.id, correlationId, {
      pickupZone: PICKUP_ZONE,
      deliveryAddress: row.delivery_address,
    });
  }
  return row;
}

export type HttpAction = Extract<Action, 'accept' | 'reject' | 'ready' | 'cancel'>;

/**
 * Apply an HTTP action with optimistic concurrency. Repeating an applied action returns the current order (200).
 * Losing a race re-reads the order and answers with the precise refusal code (409).
 */
export async function transition(orderId: string, action: HttpAction, caller: Caller, reasonText: string | undefined, correlationId: string) {
  const current = await loadVisible(orderId, caller);
  const decision = nextState(current.state, action, caller.role);
  if (decision.kind === 'alreadyApplied') return toOrder(current);
  if (decision.kind === 'refused') throw new AppError(409, decision.code, REFUSAL_MESSAGES[decision.code]);

  const updated = await inTransaction((client) => applyDecision(client, current, decision, caller.sub, reasonText, correlationId));
  if (updated) return toOrder(updated);

  // Lost the race: answer from the state the winner left.
  const now = await loadVisible(orderId, caller);
  const retry = nextState(now.state, action, caller.role);
  if (retry.kind === 'alreadyApplied') return toOrder(now);
  const code = retry.kind === 'refused' ? retry.code : 'INVALID_TRANSITION';
  throw new AppError(409, code, REFUSAL_MESSAGES[code]);
}

// ---------- Incoming events (queue order.events) ----------

/** Routing keys consumed by the order-service and the action each one triggers. */
export const EVENT_ACTIONS: Record<string, Action | 'paymentRefunded'> = {
  'payment.succeeded': 'paymentSucceeded',
  'payment.failed': 'paymentFailed',
  'courier.assigned': 'courierAssigned',
  'delivery.started': 'deliveryStarted',
  'delivery.completed': 'deliveryCompleted',
  'delivery.failed': 'deliveryFailed',
  'payment.refunded': 'paymentRefunded',
};

type Log = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

/**
 * Apply one event in one transaction: dedup by eventId, lock the order, apply the transition if it is valid from the
 * current state. A stale or out-of-order event (for example CourierAssigned on a CANCELLED order) is acknowledged,
 * logged and counted without any change (no ordering assumption, api/asyncapi.yaml).
 */
export async function applyEvent(event: Envelope, log: Log): Promise<void> {
  const action = EVENT_ACTIONS[routingKey(event.type)];
  const ctx = { eventId: event.eventId, type: event.type, orderId: event.orderId, correlationId: event.correlationId };
  if (!action) {
    log.warn(ctx, 'unexpected event type, ignored');
    return;
  }
  await inTransaction(async (client) => {
    if (!(await markProcessed(client, event.eventId))) {
      counters.duplicateEvents++;
      log.info(ctx, 'duplicate event ignored');
      return;
    }
    const { rows } = await client.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [event.orderId]);
    const order = rows[0];
    if (!order) {
      log.warn(ctx, 'event for an unknown order, ignored');
      return;
    }
    const payload = event.payload as Record<string, unknown>;

    if (action === 'paymentRefunded') {
      // No state change: the order is already CANCELLED; the refund is added to the history.
      await client.query('INSERT INTO order_history (order_id, state, by, reason) VALUES ($1, $2, $3, $4)', [
        order.id,
        order.state,
        'payment-service',
        `Refunded ${payload.amountCents} cents (transaction ${payload.transactionId})`,
      ]);
      log.info({ ...ctx, state: order.state }, 'refund recorded in the history');
      return;
    }

    const decision = nextState(order.state, action, 'system');
    if (decision.kind !== 'apply') {
      counters.staleEvents++;
      log.warn({ ...ctx, state: order.state, result: decision.kind }, 'stale_event: no transition applied');
      return;
    }
    const by = event.type.startsWith('Payment') ? 'payment-service' : 'delivery-service';
    const reason = typeof payload.reason === 'string' ? payload.reason : undefined;
    // The row is locked FOR UPDATE, so the conditional update cannot lose a race here.
    await applyDecision(client, order, decision, by, reason, event.correlationId || event.eventId);
    log.info({ ...ctx, from: order.state, to: decision.to }, 'order state changed by event');
  });
}

