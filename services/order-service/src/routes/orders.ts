/**
 * HTTP routes of the order-service (api/openapi/order.yaml).
 *
 * Roles (x-roles of the contract): create = customer; list and read = customer (own orders), staff, admin;
 * accept, reject, ready = staff; cancel = owner customer or admin. An order outside the caller's scope gives 404.
 * Every transition is applied with optimistic concurrency (ADR-03) and writes its history row and
 * its event (outbox) in the same transaction.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { createHash } from 'node:crypto';
import { allowRoles, callerOf, errorBody, buildEvent, writeOutbox, type AuthUser } from '@shop/common';
import type { OrderState, CancellationReason, OrderLineRequest, Order, OrderSummary, Address } from '../types.js';
import { ORDER_STATES } from '../types.js';
import { nextState, type TransitionAction } from '../state-machine.js';
import { config } from '../config.js';
import { ordersCreated, orderTransitions, ordersCancelled } from '../metrics.js';

/* ------------------------------------------------------------------ */
/*  Database row shapes                                                */
/* ------------------------------------------------------------------ */

interface OrderRow {
  id: string;
  customer_id: string;
  state: OrderState;
  version: number;
  total_cents: number;
  currency: string;
  delivery_address: Address;
  cancellation_reason: CancellationReason | null;
  idempotency_key: string | null;
  request_hash: string | null;
  created_at: Date;
  updated_at: Date;
}

/* ------------------------------------------------------------------ */
/*  JSON Schemas (Fastify validation, limits of the contract)          */
/* ------------------------------------------------------------------ */

const orderIdParams = {
  type: 'object',
  required: ['orderId'],
  properties: { orderId: { type: 'string', format: 'uuid' } },
} as const;

const createOrderSchema = {
  headers: {
    type: 'object',
    required: ['idempotency-key'],
    properties: { 'idempotency-key': { type: 'string', format: 'uuid' } },
  },
  body: {
    type: 'object',
    required: ['lines', 'deliveryAddress'],
    additionalProperties: false,
    properties: {
      lines: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          type: 'object',
          required: ['variantId', 'quantity'],
          additionalProperties: false,
          properties: {
            variantId: { type: 'string', minLength: 1, maxLength: 40 },
            quantity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
      deliveryAddress: {
        type: 'object',
        required: ['street', 'postalCode', 'city'],
        additionalProperties: false,
        properties: {
          street: { type: 'string', minLength: 3, maxLength: 120 },
          postalCode: { type: 'string', pattern: '^[0-9]{5}$' },
          city: { type: 'string', minLength: 1, maxLength: 80 },
        },
      },
    },
  },
} as const;

const listQuery = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ORDER_STATES },
    page: { type: 'integer', minimum: 0, default: 0 },
    size: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  },
} as const;

/** Body { reason }: required for reject; optional for cancel, where the body may be absent (validated as null). */
const reasonBody = (required: boolean) => ({
  type: 'object',
  ...(required ? { required: ['reason'] } : { nullable: true }),
  additionalProperties: false,
  properties: { reason: { type: 'string', minLength: required ? 3 : 0, maxLength: 200 } },
});

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Order id derived from the Idempotency-Key: two concurrent retries of the same request get the same
 * order id, so the catalog (idempotent by orderId) reserves the stock only once.
 */
function orderIdFor(idempotencyKey: string): string {
  const h = createHash('sha256').update(`order:${idempotencyKey.toLowerCase()}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

type Reservation =
  | { ok: true; totalCents: number; lines: { variantId: string; quantity: number; unitPriceCents: number }[] }
  | { ok: false; status: 400 | 409 | 503; code: string; message: string };

/**
 * Reserve the stock with the catalog (POST /internal/v1/stock/reservations, idempotent by orderId).
 * Prices come from the catalog, never from the client. Timeout 2 s and no retry: a slow or failing catalog
 * gives 503 CATALOG_UNAVAILABLE and nothing is stored.
 */
async function reserveStock(orderId: string, lines: OrderLineRequest[], correlationId: string): Promise<Reservation> {
  let res: Response;
  let body: unknown;
  try {
    res = await fetch(`${config.catalogServiceUrl}/internal/v1/stock/reservations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': correlationId },
      body: JSON.stringify({ orderId, lines }),
      signal: AbortSignal.timeout(config.catalogTimeoutMs),
    });
    body = await res.json();
  } catch {
    return { ok: false, status: 503, code: 'CATALOG_UNAVAILABLE', message: 'Catalog did not answer in time; nothing was created' };
  }
  const message = (body as { error?: { message?: string } })?.error?.message ?? 'Reservation refused';
  if (res.status === 409) return { ok: false, status: 409, code: 'OUT_OF_STOCK', message };
  if (res.status === 400) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message };
  if (!res.ok) return { ok: false, status: 503, code: 'CATALOG_UNAVAILABLE', message: 'Catalog unavailable; nothing was created' };
  const data = body as { totalCents: number; lines: { variantId: string; quantity: number; unitPriceCents: number }[] };
  return { ok: true, totalCents: data.totalCents, lines: data.lines };
}

function toSummary(row: Pick<OrderRow, 'id' | 'state' | 'total_cents' | 'currency' | 'version' | 'created_at'>): OrderSummary {
  return {
    orderId: row.id,
    state: row.state,
    totalCents: row.total_cents,
    currency: row.currency,
    version: row.version,
    createdAt: row.created_at.toISOString(),
  };
}

/** Load a full order (lines and history). Returns null if it does not exist. */
async function loadFullOrder(db: pg.Pool | pg.PoolClient, orderId: string): Promise<(Order & { customerId: string }) | null> {
  const { rows: [row] } = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!row) return null;
  const { rows: lines } = await db.query<{ variant_id: string; quantity: number; unit_price_cents: number }>(
    'SELECT variant_id, quantity, unit_price_cents FROM order_lines WHERE order_id = $1 ORDER BY variant_id',
    [orderId],
  );
  const { rows: history } = await db.query<{ state: OrderState; at: Date; by: string | null; reason: string | null }>(
    'SELECT state, at, "by", reason FROM order_history WHERE order_id = $1 ORDER BY at, id',
    [orderId],
  );
  return {
    ...toSummary(row),
    customerId: row.customer_id,
    deliveryAddress: row.delivery_address,
    cancellationReason: row.cancellation_reason,
    lines: lines.map((l) => ({ variantId: l.variant_id, quantity: l.quantity, unitPriceCents: l.unit_price_cents })),
    history: history.map((h) => ({
      state: h.state,
      at: h.at.toISOString(),
      ...(h.by ? { by: h.by } : {}),
      ...(h.reason ? { reason: h.reason } : {}),
    })),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Target state of each HTTP action: repeating an action already applied returns 200 (idempotent by state). */
const ACTION_TARGET: Record<'accept' | 'reject' | 'ready' | 'cancel', OrderState> = {
  accept: 'ACCEPTED',
  reject: 'CANCELLED',
  ready: 'READY_FOR_PICKUP',
  cancel: 'CANCELLED',
};

/** Payload of the event published by a transition (api/asyncapi.yaml). */
function eventPayload(eventType: string, order: OrderRow, user: AuthUser, reason: CancellationReason | null): Record<string, unknown> {
  switch (eventType) {
    case 'OrderAccepted': return { staffId: user.userId };
    case 'OrderReady': return { pickupZone: config.pickupZone, deliveryAddress: order.delivery_address };
    case 'OrderCancelled': return { reason, previousState: order.state };
    default: return {};
  }
}

/**
 * Apply an HTTP transition. Sends 404 (unknown or outside scope) or 409 and returns null on failure;
 * returns the order (with the new state, or the current one when already applied) on success.
 */
async function applyTransition(
  pool: pg.Pool,
  reply: FastifyReply,
  correlationId: string,
  orderId: string,
  action: 'accept' | 'reject' | 'ready' | 'cancel',
  user: AuthUser,
  cancellationReason: CancellationReason | null,
  comment: string | null,
): Promise<Order | null> {
  const { rows: [current] } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!current || (user.role === 'customer' && current.customer_id !== user.userId)) {
    reply.code(404).send(errorBody('NOT_FOUND', 'Order not found', correlationId));
    return null;
  }
  if (current.state === ACTION_TARGET[action]) return loadFullOrder(pool, orderId);

  const result = nextState(current.state, action as TransitionAction, user.role);
  if (!result.allowed) {
    reply.code(409).send(errorBody(result.errorCode, result.message, correlationId));
    return null;
  }

  const reason = result.nextState === 'CANCELLED' ? cancellationReason : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `UPDATE orders
          SET state = $1, version = version + 1, updated_at = now(),
              cancellation_reason = COALESCE($5, cancellation_reason)
        WHERE id = $2 AND state = $3 AND version = $4`,
      [result.nextState, orderId, current.state, current.version, reason],
    );
    if (rowCount === 0) {
      // Lost the race against another request or an event: answer 409 with the precise code.
      await client.query('ROLLBACK');
      const { rows: [fresh] } = await pool.query<{ state: OrderState }>('SELECT state FROM orders WHERE id = $1', [orderId]);
      const code = fresh?.state === 'ASSIGNED' && action === 'cancel' ? 'ORDER_ALREADY_ASSIGNED'
        : fresh?.state === 'IN_DELIVERY' && action === 'cancel' ? 'ORDER_IN_DELIVERY'
        : 'INVALID_TRANSITION';
      reply.code(409).send(errorBody(code, `Order changed concurrently, it is now ${fresh?.state}`, correlationId));
      return null;
    }
    await client.query(
      'INSERT INTO order_history (order_id, state, "by", reason) VALUES ($1, $2, $3, $4)',
      [orderId, result.nextState, user.userId, comment ?? reason],
    );
    if (result.eventType) {
      await writeOutbox(client, buildEvent(result.eventType, orderId, correlationId, eventPayload(result.eventType, current, user, reason)));
    }
    const order = await loadFullOrder(client, orderId);
    await client.query('COMMIT');

    orderTransitions.inc({ from: current.state, to: result.nextState, source: 'http' });
    if (reason) ordersCancelled.inc({ reason });
    return order;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ------------------------------------------------------------------ */
/*  Routes                                                             */
/* ------------------------------------------------------------------ */

export async function orderRoutes(app: FastifyInstance, opts: { pool: pg.Pool }): Promise<void> {
  const { pool } = opts;

  /* POST /api/v1/orders — customer */
  app.post<{ Body: { lines: OrderLineRequest[]; deliveryAddress: Address }; Headers: { 'idempotency-key': string } }>(
    '/api/v1/orders',
    { preValidation: allowRoles(['customer']), schema: createOrderSchema },
    async (req, reply) => {
      const user = callerOf(req);
      const idempotencyKey = req.headers['idempotency-key'].toLowerCase();
      const { lines, deliveryAddress } = req.body;

      const duplicated = lines.map((l) => l.variantId).filter((v, i, all) => all.indexOf(v) !== i);
      if (duplicated.length > 0) {
        reply.code(400).send(errorBody('VALIDATION_ERROR', 'Each variant may appear only once', req.id,
          [{ field: 'lines', message: `duplicated variantId ${duplicated[0]}` }]));
        return;
      }

      const requestHash = createHash('sha256').update(JSON.stringify(req.body)).digest('hex');

      /** Same key: same customer and same body replays the original 201, anything else is 422. */
      const replay = async (): Promise<OrderSummary | null> => {
        const { rows: [existing] } = await pool.query<OrderRow>('SELECT * FROM orders WHERE idempotency_key = $1', [idempotencyKey]);
        if (!existing) return null;
        if (existing.customer_id !== user.userId || existing.request_hash !== requestHash) {
          reply.code(422).send(errorBody('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with another request', req.id));
          return null;
        }
        reply.code(201).header('location', `/api/v1/orders/${existing.id}`);
        return toSummary(existing);
      };

      const previous = await replay();
      if (previous || reply.sent) return previous ?? undefined;

      const orderId = orderIdFor(idempotencyKey);
      const reservation = await reserveStock(orderId, lines, req.id);
      if (!reservation.ok) {
        reply.code(reservation.status).send(errorBody(reservation.code, reservation.message, req.id));
        return;
      }

      const client = await pool.connect();
      let created: OrderRow;
      try {
        await client.query('BEGIN');
        ({ rows: [created] } = await client.query<OrderRow>(
          `INSERT INTO orders (id, customer_id, state, version, total_cents, currency, delivery_address, idempotency_key, request_hash)
           VALUES ($1, $2, 'PENDING_PAYMENT', 1, $3, 'EUR', $4::jsonb, $5, $6)
           RETURNING *`,
          [orderId, user.userId, reservation.totalCents, JSON.stringify(deliveryAddress), idempotencyKey, requestHash],
        ));
        for (const line of reservation.lines) {
          await client.query(
            'INSERT INTO order_lines (order_id, variant_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4)',
            [orderId, line.variantId, line.quantity, line.unitPriceCents],
          );
        }
        await client.query(
          `INSERT INTO order_history (order_id, state, "by") VALUES ($1, 'PENDING_PAYMENT', $2)`,
          [orderId, user.userId],
        );
        await writeOutbox(client, buildEvent('OrderCreated', orderId, req.id, {
          customerId: user.userId,
          totalCents: reservation.totalCents,
          currency: 'EUR',
        }));
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        // A concurrent request with the same key committed first: answer like a replay.
        if ((err as { code?: string }).code === '23505') {
          const winner = await replay();
          if (winner || reply.sent) return winner ?? undefined;
        }
        throw err;
      } finally {
        client.release();
      }

      ordersCreated.inc();
      req.log.info({ orderId, totalCents: reservation.totalCents }, 'Order created');
      reply.code(201).header('location', `/api/v1/orders/${orderId}`);
      return toSummary(created);
    },
  );

  /* GET /api/v1/orders — customer (own orders), staff, admin */
  app.get<{ Querystring: { status?: OrderState; page: number; size: number } }>(
    '/api/v1/orders',
    { preValidation: allowRoles(['customer', 'staff', 'admin']), schema: { querystring: listQuery } },
    async (req, reply) => {
      const user = callerOf(req);
      const { page, size } = req.query;
      const customerFilter = user.role === 'customer' ? user.userId : null;
      const status = req.query.status ?? null;

      const { rows } = await pool.query<OrderRow>(
        `SELECT id, state, total_cents, currency, version, created_at FROM orders
          WHERE ($1::text IS NULL OR customer_id = $1) AND ($2::text IS NULL OR state = $2)
          ORDER BY created_at DESC, id LIMIT $3 OFFSET $4`,
        [customerFilter, status, size, page * size],
      );
      const { rows: [{ count }] } = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM orders
          WHERE ($1::text IS NULL OR customer_id = $1) AND ($2::text IS NULL OR state = $2)`,
        [customerFilter, status],
      );
      return { items: rows.map(toSummary), page, size, totalItems: Number(count) };
    },
  );

  /* GET /api/v1/orders/:orderId — owner customer, staff, admin */
  app.get<{ Params: { orderId: string } }>(
    '/api/v1/orders/:orderId',
    { preValidation: allowRoles(['customer', 'staff', 'admin']), schema: { params: orderIdParams } },
    async (req, reply) => {
      const user = callerOf(req);
      const order = await loadFullOrder(pool, req.params.orderId);
      if (!order || (user.role === 'customer' && order.customerId !== user.userId)) {
        reply.code(404).send(errorBody('NOT_FOUND', 'Order not found', req.id));
        return;
      }
      return order;
    },
  );

  /* POST /api/v1/orders/:orderId/accept — staff (PAID -> ACCEPTED) */
  app.post<{ Params: { orderId: string } }>(
    '/api/v1/orders/:orderId/accept',
    { preValidation: allowRoles(['staff']), schema: { params: orderIdParams } },
    async (req, reply) => {
      const user = callerOf(req);
      return (await applyTransition(pool, reply, req.id, req.params.orderId, 'accept', user, null, null)) ?? undefined;
    },
  );

  /* POST /api/v1/orders/:orderId/reject — staff (PAID -> CANCELLED, refund follows) */
  app.post<{ Params: { orderId: string }; Body: { reason: string } }>(
    '/api/v1/orders/:orderId/reject',
    { preValidation: allowRoles(['staff']), schema: { params: orderIdParams, body: reasonBody(true) } },
    async (req, reply) => {
      const user = callerOf(req);
      return (await applyTransition(pool, reply, req.id, req.params.orderId, 'reject', user, 'STAFF_REJECTED', req.body.reason)) ?? undefined;
    },
  );

  /* POST /api/v1/orders/:orderId/ready — staff (ACCEPTED -> READY_FOR_PICKUP, publishes OrderReady) */
  app.post<{ Params: { orderId: string } }>(
    '/api/v1/orders/:orderId/ready',
    { preValidation: allowRoles(['staff']), schema: { params: orderIdParams } },
    async (req, reply) => {
      const user = callerOf(req);
      return (await applyTransition(pool, reply, req.id, req.params.orderId, 'ready', user, null, null)) ?? undefined;
    },
  );

  /* POST /api/v1/orders/:orderId/cancel — owner customer (up to READY_FOR_PICKUP) or admin (also ASSIGNED) */
  app.post<{ Params: { orderId: string }; Body: { reason?: string } | undefined }>(
    '/api/v1/orders/:orderId/cancel',
    { preValidation: allowRoles(['customer', 'admin']), schema: { params: orderIdParams, body: reasonBody(false) } },
    async (req, reply) => {
      const user = callerOf(req);
      const reason: CancellationReason = user.role === 'admin' ? 'ADMIN_REQUEST' : 'CUSTOMER_REQUEST';
      return (await applyTransition(pool, reply, req.id, req.params.orderId, 'cancel', user, reason, req.body?.reason || null)) ?? undefined;
    },
  );
}
