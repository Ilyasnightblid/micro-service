/**
 * HTTP routes for the order-service, matching api/openapi/order.yaml.
 * Registered as a Fastify plugin from server.ts.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import pg from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import type {
  OrderState,
  CancellationReason,
  Role,
  OrderLineRequest,
  Order,
  OrderSummary,
  Address,
} from '../types.js';
import { nextState, type TransitionAction } from '../state-machine.js';
import { errorBody } from '../errors.js';
import { config } from '../config.js';

/* ------------------------------------------------------------------ */
/*  Database row shapes (snake_case coming from pg)                    */
/* ------------------------------------------------------------------ */

interface OrderRow {
  id: string;
  customer_id: string;
  state: string;
  version: number;
  total_cents: number;
  currency: string;
  delivery_address: Address;
  cancellation_reason: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  created_at: Date;
  updated_at: Date;
}

interface OrderLineRow {
  variant_id: string;
  quantity: number;
  unit_price_cents: number;
}

interface HistoryRow {
  state: string;
  at: Date;
  by: string | null;
  reason: string | null;
}

/* ------------------------------------------------------------------ */
/*  JSON Schema fragments (Fastify validation)                        */
/* ------------------------------------------------------------------ */

const addressSchema = {
  type: 'object',
  required: ['street', 'postalCode', 'city'],
  additionalProperties: false,
  properties: {
    street: { type: 'string', minLength: 3, maxLength: 120 },
    postalCode: { type: 'string', pattern: '^[0-9]{5}$' },
    city: { type: 'string', minLength: 1, maxLength: 80 },
  },
} as const;

const createOrderSchema = {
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
    deliveryAddress: addressSchema,
  },
} as const;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Extract user context from the request.
 * TODO (step 4): replace with JWT token extraction via Keycloak JWKS.
 */
function getUserContext(req: FastifyRequest): { userId: string; role: Role } {
  const userId = (req.headers['x-user-id'] as string | undefined) ?? 'anonymous';
  const roleHeader = req.headers['x-user-role'] as string | undefined;
  const validRoles: Role[] = ['customer', 'staff', 'courier', 'admin'];
  const role: Role = validRoles.includes(roleHeader as Role) ? (roleHeader as Role) : 'customer';
  return { userId, role };
}

/**
 * Reserve stock via the catalog service's internal reservation endpoint.
 * POST /internal/v1/stock/reservations — atomic, idempotent by orderId.
 * Returns priced lines with unit prices from the catalog DB.
 */
async function reserveStock(
  orderId: string,
  lines: OrderLineRequest[],
  correlationId: string,
): Promise<{ totalCents: number; pricedLines: { variantId: string; quantity: number; unitPriceCents: number }[] }> {
  const url = `${config.catalogServiceUrl}/internal/v1/stock/reservations`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.catalogTimeoutMs);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Correlation-Id': correlationId,
      },
      body: JSON.stringify({
        orderId,
        lines: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text();
      const err = new Error(`Catalog reservation failed: ${res.status} ${body}`);
      (err as Error & { statusCode: number }).statusCode = res.status;
      throw err;
    }

    const data = (await res.json()) as {
      reservationId: string;
      orderId: string;
      totalCents: number;
      lines: { variantId: string; quantity: number; unitPriceCents: number }[];
    };

    return {
      totalCents: data.totalCents,
      pricedLines: data.lines.map((l) => ({
        variantId: l.variantId,
        quantity: l.quantity,
        unitPriceCents: l.unitPriceCents,
      })),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Load a full order (with lines and history) by id. Returns null if not found. */
async function loadFullOrder(pool: pg.Pool, orderId: string): Promise<Order | null> {
  const { rows: [row] } = await pool.query<OrderRow>(
    'SELECT * FROM orders WHERE id = $1',
    [orderId],
  );
  if (!row) return null;

  const { rows: lines } = await pool.query<OrderLineRow>(
    'SELECT variant_id, quantity, unit_price_cents FROM order_lines WHERE order_id = $1',
    [orderId],
  );

  const { rows: history } = await pool.query<HistoryRow>(
    'SELECT state, at, "by", reason FROM order_history WHERE order_id = $1 ORDER BY at ASC',
    [orderId],
  );

  return {
    orderId: row.id,
    customerId: row.customer_id,
    state: row.state as OrderState,
    version: row.version,
    totalCents: row.total_cents,
    currency: row.currency,
    deliveryAddress: row.delivery_address,
    cancellationReason: (row.cancellation_reason as CancellationReason) ?? null,
    lines: lines.map((l) => ({
      variantId: l.variant_id,
      quantity: l.quantity,
      unitPriceCents: l.unit_price_cents,
    })),
    history: history.map((h) => ({
      state: h.state as OrderState,
      at: h.at.toISOString(),
      ...(h.by ? { by: h.by } : {}),
      ...(h.reason ? { reason: h.reason } : {}),
    })),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Build the event envelope stored in the outbox (matches api/asyncapi.yaml). */
function buildEventEnvelope(
  eventType: string,
  orderId: string,
  correlationId: string,
  payload: Record<string, unknown>,
): { eventId: string; envelope: Record<string, unknown> } {
  const eventId = randomUUID();
  return {
    eventId,
    envelope: {
      eventId,
      type: eventType,
      version: 1,
      occurredAt: new Date().toISOString(),
      correlationId,
      orderId,
      payload,
    },
  };
}

/** The expected target state for each HTTP action (used for idempotent-by-state check). */
const IDEMPOTENT_TARGET: Partial<Record<TransitionAction, OrderState>> = {
  accept: 'ACCEPTED',
  reject: 'CANCELLED',
  ready: 'READY_FOR_PICKUP',
  cancel: 'CANCELLED',
};

/**
 * Apply a state transition with optimistic concurrency (ADR-03).
 * Writes history + outbox in the same transaction.
 * Returns the full order on success, or sends a 409/404 and returns null.
 */
async function applyTransition(
  pool: pg.Pool,
  orderId: string,
  action: TransitionAction,
  userId: string,
  role: Role,
  cancellationReason: CancellationReason | null,
  historyReason: string | null,
  correlationId: string,
  reply: FastifyReply,
): Promise<Order | null> {
  const { rows: [current] } = await pool.query<OrderRow>(
    'SELECT * FROM orders WHERE id = $1',
    [orderId],
  );
  if (!current) {
    reply.code(404).send(errorBody('NOT_FOUND', 'Order not found', correlationId));
    return null;
  }

  // Scope: customer can only act on their own orders.
  if (role === 'customer' && current.customer_id !== userId) {
    reply.code(404).send(errorBody('NOT_FOUND', 'Order not found', correlationId));
    return null;
  }

  // Idempotent by state: repeating a transition already applied returns 200.
  const target = IDEMPOTENT_TARGET[action];
  if (target && current.state === target) {
    return await loadFullOrder(pool, orderId);
  }

  // Check the state machine.
  const result = nextState(current.state as OrderState, action, role);
  if (!result.allowed) {
    const status = result.errorCode === 'INVALID_TRANSITION' ? 409
      : result.errorCode === 'ORDER_IN_DELIVERY' ? 409
      : result.errorCode === 'ORDER_ALREADY_ASSIGNED' ? 409
      : 409;
    reply.code(status).send(errorBody(result.errorCode, result.message, correlationId));
    return null;
  }

  // Apply with optimistic concurrency: UPDATE WHERE state + version.
  const dbCancelReason = result.nextState === 'CANCELLED' ? cancellationReason : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: [updated] } = await client.query<OrderRow>(
      `UPDATE orders
          SET state = $1, version = version + 1, updated_at = now(),
              cancellation_reason = COALESCE($5, cancellation_reason)
        WHERE id = $2 AND state = $3 AND version = $4
        RETURNING *`,
      [result.nextState, orderId, current.state, current.version, dbCancelReason],
    );

    if (!updated) {
      await client.query('ROLLBACK');
      // Lost the race: re-read and return 409 with the precise code.
      const { rows: [fresh] } = await pool.query<OrderRow>(
        'SELECT state FROM orders WHERE id = $1',
        [orderId],
      );
      const code =
        fresh?.state === 'ASSIGNED' ? 'ORDER_ALREADY_ASSIGNED'
        : fresh?.state === 'IN_DELIVERY' ? 'ORDER_IN_DELIVERY'
        : 'INVALID_TRANSITION';
      reply.code(409).send(errorBody(code, `Order is now ${fresh?.state ?? 'unknown'}`, correlationId));
      return null;
    }

    // History row.
    await client.query(
      'INSERT INTO order_history (order_id, state, "by", reason) VALUES ($1, $2, $3, $4)',
      [orderId, result.nextState, userId, historyReason],
    );

    // Outbox row (relay publishes in iteration 3).
    if (result.eventType) {
      const eventPayload: Record<string, unknown> =
        result.eventType === 'OrderAccepted' ? { staffId: userId }
        : result.eventType === 'OrderReady' ? { pickupZone: 'Shop back door', deliveryAddress: current.delivery_address }
        : result.eventType === 'OrderCancelled' ? { reason: cancellationReason ?? 'CUSTOMER_REQUEST', previousState: current.state }
        : {};
      const { eventId, envelope } = buildEventEnvelope(result.eventType, orderId, correlationId, eventPayload);
      await client.query(
        'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
        [eventId, result.eventType, result.routingKey, JSON.stringify(envelope)],
      );
    }

    await client.query('COMMIT');
    return await loadFullOrder(pool, orderId);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ------------------------------------------------------------------ */
/*  Plugin: register all order routes                                  */
/* ------------------------------------------------------------------ */

export async function orderRoutes(
  app: FastifyInstance,
  opts: { pool: pg.Pool },
): Promise<void> {
  const { pool } = opts;

  /* ---- POST /api/v1/orders ---- */
  app.post<{ Body: { lines: OrderLineRequest[]; deliveryAddress: Address } }>(
    '/api/v1/orders',
    {
      schema: {
        body: createOrderSchema,
      },
    },
    async (req, reply) => {
      const { userId } = getUserContext(req);
      const correlationId = req.id;
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;

      if (!idempotencyKey) {
        reply.code(400).send(errorBody('VALIDATION_ERROR', 'Idempotency-Key header is required', correlationId));
        return;
      }

      const bodyHash = createHash('sha256').update(JSON.stringify(req.body)).digest('hex');

      // Check idempotency: same key + same hash => return stored order.
      const { rows: [existing] } = await pool.query<{ id: string; request_hash: string | null }>(
        'SELECT id, request_hash FROM orders WHERE idempotency_key = $1',
        [idempotencyKey],
      );
      if (existing) {
        if (existing.request_hash === bodyHash) {
          const order = await loadFullOrder(pool, existing.id);
          if (order) {
            reply.code(201).header('location', `/api/v1/orders/${order.orderId}`);
            return { orderId: order.orderId, state: order.state, totalCents: order.totalCents, currency: order.currency, version: order.version, createdAt: order.createdAt };
          }
        }
        reply.code(422).send(errorBody('IDEMPOTENCY_KEY_REUSED', 'Same key with different body', correlationId));
        return;
      }

      // Create orderId first so the reservation is idempotent by orderId.
      const orderId = randomUUID();

      // Reserve stock via the catalog service.
      let reservation: Awaited<ReturnType<typeof reserveStock>>;
      try {
        reservation = await reserveStock(orderId, req.body.lines, correlationId);
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 409) {
          reply.code(409).send(errorBody('OUT_OF_STOCK', 'One or more items are out of stock', correlationId));
          return;
        }
        throw err;
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        await client.query(
          `INSERT INTO orders (id, customer_id, state, version, total_cents, currency, delivery_address, idempotency_key, request_hash)
           VALUES ($1, $2, 'PENDING_PAYMENT', 1, $3, 'EUR', $4::jsonb, $5, $6)`,
          [orderId, userId, reservation.totalCents, JSON.stringify(req.body.deliveryAddress), idempotencyKey, bodyHash],
        );

        for (const line of reservation.pricedLines) {
          await client.query(
            'INSERT INTO order_lines (order_id, variant_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4)',
            [orderId, line.variantId, line.quantity, line.unitPriceCents],
          );
        }

        await client.query(
          'INSERT INTO order_history (order_id, state, "by") VALUES ($1, \'PENDING_PAYMENT\', $2)',
          [orderId, userId],
        );

        // Outbox: OrderCreated event.
        const { eventId, envelope } = buildEventEnvelope(
          'OrderCreated', orderId, correlationId,
          { customerId: userId, totalCents: reservation.totalCents, currency: 'EUR' },
        );
        await client.query(
          'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
          [eventId, 'OrderCreated', 'order.created', JSON.stringify(envelope)],
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        // Unique-constraint race on idempotency_key: another request won.
        if ((err as { code?: string }).code === '23505') {
          const { rows: [dup] } = await pool.query<{ id: string; request_hash: string | null }>(
            'SELECT id, request_hash FROM orders WHERE idempotency_key = $1',
            [idempotencyKey],
          );
          if (dup?.request_hash === bodyHash) {
            const order = await loadFullOrder(pool, dup.id);
            if (order) {
              reply.code(201).header('location', `/api/v1/orders/${order.orderId}`);
              return { orderId: order.orderId, state: order.state, totalCents: order.totalCents, currency: order.currency, version: order.version, createdAt: order.createdAt };
            }
          }
          reply.code(422).send(errorBody('IDEMPOTENCY_KEY_REUSED', 'Same key with different body', correlationId));
          return;
        }
        throw err;
      } finally {
        client.release();
      }

      reply.code(201).header('location', `/api/v1/orders/${orderId}`);
      return {
        orderId,
        state: 'PENDING_PAYMENT' as const,
        totalCents: reservation.totalCents,
        currency: 'EUR',
        version: 1,
        createdAt: new Date().toISOString(),
      } satisfies OrderSummary;
    },
  );

  /* ---- GET /api/v1/orders ---- */
  app.get<{ Querystring: { page?: string; size?: string; status?: string } }>(
    '/api/v1/orders',
    async (req) => {
      const { userId, role } = getUserContext(req);
      const page = Math.max(0, Number(req.query.page ?? 0));
      const size = Math.min(100, Math.max(1, Number(req.query.size ?? 20)));
      const status = req.query.status ?? null;
      const offset = page * size;

      // Customer sees only their own orders; staff/admin see all.
      const customerFilter = role === 'customer' ? userId : null;

      const { rows } = await pool.query<{ id: string; state: string; total_cents: number; currency: string; version: number; created_at: Date }>(
        `SELECT id, state, total_cents, currency, version, created_at
           FROM orders
          WHERE ($1::text IS NULL OR customer_id = $1)
            AND ($2::text IS NULL OR state = $2)
          ORDER BY created_at DESC
          LIMIT $3 OFFSET $4`,
        [customerFilter, status, size, offset],
      );

      const { rows: [{ count }] } = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count
           FROM orders
          WHERE ($1::text IS NULL OR customer_id = $1)
            AND ($2::text IS NULL OR state = $2)`,
        [customerFilter, status],
      );

      return {
        items: rows.map((r) => ({
          orderId: r.id,
          state: r.state as OrderState,
          totalCents: r.total_cents,
          currency: r.currency,
          version: r.version,
          createdAt: r.created_at.toISOString(),
        })),
        page,
        size,
        totalItems: Number(count),
      };
    },
  );

  /* ---- GET /api/v1/orders/:orderId ---- */
  app.get<{ Params: { orderId: string } }>(
    '/api/v1/orders/:orderId',
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      const order = await loadFullOrder(pool, req.params.orderId);

      if (!order) {
        reply.code(404).send(errorBody('NOT_FOUND', 'Order not found', req.id));
        return;
      }
      if (role === 'customer' && order.customerId !== userId) {
        reply.code(404).send(errorBody('NOT_FOUND', 'Order not found', req.id));
        return;
      }

      return order;
    },
  );

  /* ---- POST /api/v1/orders/:orderId/accept ---- */
  app.post<{ Params: { orderId: string } }>(
    '/api/v1/orders/:orderId/accept',
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      const order = await applyTransition(pool, req.params.orderId, 'accept', userId, role, null, null, req.id, reply);
      if (order) return order;
    },
  );

  /* ---- POST /api/v1/orders/:orderId/reject ---- */
  app.post<{ Params: { orderId: string }; Body: { reason?: string } }>(
    '/api/v1/orders/:orderId/reject',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            reason: { type: 'string', maxLength: 200 },
          },
        },
      },
    },
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      const order = await applyTransition(
        pool, req.params.orderId, 'reject', userId, role,
        'STAFF_REJECTED', req.body?.reason ?? null, req.id, reply,
      );
      if (order) return order;
    },
  );

  /* ---- POST /api/v1/orders/:orderId/ready ---- */
  app.post<{ Params: { orderId: string } }>(
    '/api/v1/orders/:orderId/ready',
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      const order = await applyTransition(pool, req.params.orderId, 'ready', userId, role, null, null, req.id, reply);
      if (order) return order;
    },
  );

  /* ---- POST /api/v1/orders/:orderId/cancel ---- */
  app.post<{ Params: { orderId: string }; Body: { reason?: string } }>(
    '/api/v1/orders/:orderId/cancel',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            reason: { type: 'string', maxLength: 200 },
          },
        },
      },
    },
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      const cancelReason: CancellationReason = role === 'admin' ? 'ADMIN_REQUEST' : 'CUSTOMER_REQUEST';
      const order = await applyTransition(
        pool, req.params.orderId, 'cancel', userId, role,
        cancelReason, req.body?.reason ?? null, req.id, reply,
      );
      if (order) return order;
    },
  );
}
