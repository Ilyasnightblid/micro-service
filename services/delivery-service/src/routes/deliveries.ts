/**
 * Delivery HTTP routes (api/openapi/delivery.yaml).
 *
 * GET  /api/v1/deliveries/mine              courier: deliveries assigned to the caller
 * GET  /api/v1/deliveries/:id               assigned courier, staff, admin
 * POST /api/v1/deliveries/:id/start         assigned courier: ASSIGNED -> IN_DELIVERY (DeliveryStarted)
 * POST /api/v1/deliveries/:id/end           assigned courier: IN_DELIVERY -> DELIVERED (DeliveryCompleted, courier FREE)
 * POST /api/v1/deliveries/:id/problem       assigned courier: IN_DELIVERY -> FAILED (DeliveryFailed, courier FREE)
 * GET|POST /api/v1/couriers                 admin
 *
 * A delivery of another courier gives 404 (its existence is not revealed). Transitions are idempotent by
 * state, and a freed courier is immediately given the oldest waiting order.
 */

import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { allowRoles, callerOf, errorBody, buildEvent, writeOutbox, type AuthUser } from '@shop/common';
import { assignWaitingOrders } from '../assignment.js';
import { assignments, deliveryTransitions } from '../metrics.js';

const DELIVERY_STATES = ['ASSIGNED', 'IN_DELIVERY', 'DELIVERED', 'FAILED', 'CANCELLED'] as const;
type DeliveryState = (typeof DELIVERY_STATES)[number];

interface DeliveryRow {
  id: string;
  order_id: string;
  courier_id: string;
  state: DeliveryState;
  pickup_zone: string;
  delivery_address: Record<string, unknown>;
  assigned_at: Date;
  started_at: Date | null;
  ended_at: Date | null;
  failure_reason: string | null;
}

const deliveryIdParams = {
  type: 'object',
  required: ['deliveryId'],
  properties: { deliveryId: { type: 'string', format: 'uuid' } },
} as const;

const pageQuery = {
  page: { type: 'integer', minimum: 0, default: 0 },
  size: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
} as const;

function formatDelivery(d: DeliveryRow) {
  return {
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
  };
}

/** A courier only sees their own deliveries. */
function inScope(d: DeliveryRow | undefined, user: AuthUser): d is DeliveryRow {
  return !!d && (user.role !== 'courier' || d.courier_id === user.userId);
}

interface TransitionSpec {
  from: DeliveryState;
  to: DeliveryState;
  event: 'DeliveryStarted' | 'DeliveryCompleted' | 'DeliveryFailed';
  freesCourier: boolean;
}

const TRANSITIONS = {
  start: { from: 'ASSIGNED', to: 'IN_DELIVERY', event: 'DeliveryStarted', freesCourier: false },
  end: { from: 'IN_DELIVERY', to: 'DELIVERED', event: 'DeliveryCompleted', freesCourier: true },
  problem: { from: 'IN_DELIVERY', to: 'FAILED', event: 'DeliveryFailed', freesCourier: true },
} satisfies Record<string, TransitionSpec>;

/** Apply a courier transition on the caller's delivery (row locked for the whole transaction). */
async function applyTransition(
  pool: pg.Pool,
  reply: FastifyReply,
  correlationId: string,
  deliveryId: string,
  user: AuthUser,
  spec: TransitionSpec,
  reason: string | null,
  log: FastifyBaseLogger,
) {
  let assigned = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [d] } = await client.query<DeliveryRow>('SELECT * FROM deliveries WHERE id = $1 FOR UPDATE', [deliveryId]);
    if (!inScope(d, user)) {
      await client.query('ROLLBACK');
      reply.code(404).send(errorBody('NOT_FOUND', 'Delivery not found', correlationId));
      return;
    }
    if (d.state === spec.to) {
      await client.query('ROLLBACK');
      return formatDelivery(d);
    }
    if (d.state !== spec.from) {
      await client.query('ROLLBACK');
      reply.code(409).send(errorBody('INVALID_TRANSITION', `Delivery is ${d.state}, expected ${spec.from}`, correlationId));
      return;
    }

    const { rows: [updated] } = await client.query<DeliveryRow>(
      `UPDATE deliveries
          SET state = $2,
              started_at = CASE WHEN $2 = 'IN_DELIVERY' THEN now() ELSE started_at END,
              ended_at = CASE WHEN $2 IN ('DELIVERED', 'FAILED') THEN now() ELSE ended_at END,
              failure_reason = COALESCE($3, failure_reason)
        WHERE id = $1
        RETURNING *`,
      [d.id, spec.to, reason],
    );
    const payload: Record<string, unknown> = { deliveryId: d.id };
    if (spec.event === 'DeliveryCompleted') payload.completedAt = updated.ended_at?.toISOString();
    if (spec.event === 'DeliveryFailed') payload.reason = reason;
    await writeOutbox(client, buildEvent(spec.event, d.order_id, correlationId, payload));

    if (spec.freesCourier) {
      await client.query(`UPDATE couriers SET status = 'FREE' WHERE id = $1`, [d.courier_id]);
      assigned = await assignWaitingOrders(client, log);
    }
    await client.query('COMMIT');

    deliveryTransitions.inc({ to: spec.to });
    if (assigned > 0) assignments.inc(assigned);
    log.info({ deliveryId: d.id, orderId: d.order_id, from: d.state, to: spec.to }, 'Delivery transition applied');
    return formatDelivery(updated);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function deliveryRoutes(app: FastifyInstance, opts: { pool: pg.Pool }): Promise<void> {
  const { pool } = opts;

  /* GET /api/v1/deliveries/mine — courier */
  app.get<{ Querystring: { state?: DeliveryState; page: number; size: number } }>(
    '/api/v1/deliveries/mine',
    { preValidation: allowRoles(['courier']), schema: { querystring: { type: 'object', properties: { state: { type: 'string', enum: DELIVERY_STATES }, ...pageQuery } } } },
    async (req, reply) => {
      const user = callerOf(req);
      const { page, size } = req.query;
      const state = req.query.state ?? null;
      const { rows } = await pool.query<DeliveryRow>(
        `SELECT * FROM deliveries WHERE courier_id = $1 AND ($2::text IS NULL OR state = $2)
          ORDER BY assigned_at DESC, id LIMIT $3 OFFSET $4`,
        [user.userId, state, size, page * size],
      );
      const { rows: [{ count }] } = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM deliveries WHERE courier_id = $1 AND ($2::text IS NULL OR state = $2)`,
        [user.userId, state],
      );
      return { items: rows.map(formatDelivery), page, size, totalItems: Number(count) };
    },
  );

  /* GET /api/v1/deliveries/:deliveryId — assigned courier, staff, admin */
  app.get<{ Params: { deliveryId: string } }>(
    '/api/v1/deliveries/:deliveryId',
    { preValidation: allowRoles(['courier', 'staff', 'admin']), schema: { params: deliveryIdParams } },
    async (req, reply) => {
      const user = callerOf(req);
      const { rows: [d] } = await pool.query<DeliveryRow>('SELECT * FROM deliveries WHERE id = $1', [req.params.deliveryId]);
      if (!inScope(d, user)) {
        reply.code(404).send(errorBody('NOT_FOUND', 'Delivery not found', req.id));
        return;
      }
      return formatDelivery(d);
    },
  );

  /* POST /api/v1/deliveries/:deliveryId/start — assigned courier */
  app.post<{ Params: { deliveryId: string } }>(
    '/api/v1/deliveries/:deliveryId/start',
    { preValidation: allowRoles(['courier']), schema: { params: deliveryIdParams } },
    async (req, reply) => {
      const user = callerOf(req);
      return applyTransition(pool, reply, req.id, req.params.deliveryId, user, TRANSITIONS.start, null, req.log);
    },
  );

  /* POST /api/v1/deliveries/:deliveryId/end — assigned courier */
  app.post<{ Params: { deliveryId: string } }>(
    '/api/v1/deliveries/:deliveryId/end',
    { preValidation: allowRoles(['courier']), schema: { params: deliveryIdParams } },
    async (req, reply) => {
      const user = callerOf(req);
      return applyTransition(pool, reply, req.id, req.params.deliveryId, user, TRANSITIONS.end, null, req.log);
    },
  );

  /* POST /api/v1/deliveries/:deliveryId/problem — assigned courier */
  app.post<{ Params: { deliveryId: string }; Body: { reason: string } }>(
    '/api/v1/deliveries/:deliveryId/problem',
    {
      preValidation: allowRoles(['courier']),
      schema: {
        params: deliveryIdParams,
        body: {
          type: 'object',
          required: ['reason'],
          additionalProperties: false,
          properties: { reason: { type: 'string', minLength: 3, maxLength: 200 } },
        },
      },
    },
    async (req, reply) => {
      const user = callerOf(req);
      return applyTransition(pool, reply, req.id, req.params.deliveryId, user, TRANSITIONS.problem, req.body.reason, req.log);
    },
  );

  /* GET /api/v1/couriers — admin */
  app.get<{ Querystring: { page: number; size: number } }>(
    '/api/v1/couriers',
    { preValidation: allowRoles(['admin']), schema: { querystring: { type: 'object', properties: pageQuery } } },
    async (req, reply) => {
      const { page, size } = req.query;
      const { rows } = await pool.query<{ id: string; name: string; phone: string | null; status: string }>(
        'SELECT id, name, phone, status FROM couriers ORDER BY name, id LIMIT $1 OFFSET $2',
        [size, page * size],
      );
      const { rows: [{ count }] } = await pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM couriers');
      return {
        items: rows.map((c) => ({ courierId: c.id, name: c.name, ...(c.phone ? { phone: c.phone } : {}), status: c.status })),
        page,
        size,
        totalItems: Number(count),
      };
    },
  );

  /* POST /api/v1/couriers — admin: register a courier whose Keycloak account was created by the admin */
  app.post<{ Body: { courierId: string; name: string; phone?: string } }>(
    '/api/v1/couriers',
    {
      preValidation: allowRoles(['admin']),
      schema: {
        body: {
          type: 'object',
          required: ['courierId', 'name'],
          additionalProperties: false,
          properties: {
            courierId: { type: 'string', minLength: 1, maxLength: 64 },
            name: { type: 'string', minLength: 2, maxLength: 80 },
            phone: { type: 'string', pattern: '^\\+?[0-9 ]{8,20}$' },
          },
        },
      },
    },
    async (req, reply) => {
      const { courierId, name, phone } = req.body;
      let assigned = 0;
      let status = 'FREE';
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('INSERT INTO couriers (id, name, phone) VALUES ($1, $2, $3)', [courierId, name, phone ?? null]);
        assigned = await assignWaitingOrders(client, req.log);
        ({ rows: [{ status }] } = await client.query<{ status: string }>('SELECT status FROM couriers WHERE id = $1', [courierId]));
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        if ((err as { code?: string }).code === '23505') {
          reply.code(409).send(errorBody('COURIER_EXISTS', 'Courier already registered', req.id));
          return;
        }
        throw err;
      } finally {
        client.release();
      }
      if (assigned > 0) assignments.inc(assigned);
      reply.code(201);
      return { courierId, name, ...(phone ? { phone } : {}), status };
    },
  );
}
