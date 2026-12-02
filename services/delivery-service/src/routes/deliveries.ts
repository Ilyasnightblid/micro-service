/**
 * Delivery lifecycle HTTP routes.
 * start: ASSIGNED → IN_DELIVERY (courier only)
 * end: IN_DELIVERY → DELIVERED (courier only, courier → FREE)
 * problem: IN_DELIVERY → FAILED (courier only, courier → FREE)
 * Also: list my deliveries, get delivery, list/register couriers.
 */

import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { errorBody } from '../errors.js';

type Role = 'customer' | 'staff' | 'courier' | 'admin';

interface DeliveryRow {
  id: string;
  order_id: string;
  courier_id: string;
  state: string;
  pickup_zone: string;
  delivery_address: Record<string, unknown>;
  assigned_at: Date;
  started_at: Date | null;
  ended_at: Date | null;
  failure_reason: string | null;
}

function getUserContext(req: { headers: Record<string, string | string[] | undefined> }): { userId: string; role: Role } {
  const userId = (req.headers['x-user-id'] as string) ?? 'anonymous';
  const roleHeader = req.headers['x-user-role'] as string | undefined;
  const validRoles: Role[] = ['customer', 'staff', 'courier', 'admin'];
  const role: Role = validRoles.includes(roleHeader as Role) ? (roleHeader as Role) : 'customer';
  return { userId, role };
}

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

function buildEnvelope(
  type: string,
  orderId: string,
  correlationId: string,
  payload: Record<string, unknown>,
): { eventId: string; envelope: Record<string, unknown> } {
  const eventId = randomUUID();
  return {
    eventId,
    envelope: { eventId, type, version: 1, occurredAt: new Date().toISOString(), correlationId, orderId, payload },
  };
}

export async function deliveryRoutes(
  app: FastifyInstance,
  opts: { pool: pg.Pool },
): Promise<void> {
  const { pool } = opts;

  // GET /api/v1/deliveries/mine (courier only)
  app.get<{ Querystring: { state?: string; page?: string; size?: string } }>(
    '/api/v1/deliveries/mine',
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      if (role !== 'courier' && role !== 'admin') {
        reply.code(403).send(errorBody('FORBIDDEN', 'Courier role required', req.id));
        return;
      }
      const page = Math.max(0, Number(req.query.page ?? 0));
      const size = Math.min(100, Math.max(1, Number(req.query.size ?? 20)));
      const state = req.query.state ?? null;

      const { rows } = await pool.query<DeliveryRow>(
        `SELECT * FROM deliveries
          WHERE courier_id = $1 AND ($2::text IS NULL OR state = $2)
          ORDER BY assigned_at DESC LIMIT $3 OFFSET $4`,
        [userId, state, size, page * size],
      );
      const { rows: [{ count }] } = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM deliveries
          WHERE courier_id = $1 AND ($2::text IS NULL OR state = $2)`,
        [userId, state],
      );

      return { items: rows.map(formatDelivery), page, size, totalItems: Number(count) };
    },
  );

  // GET /api/v1/deliveries/:deliveryId
  app.get<{ Params: { deliveryId: string } }>(
    '/api/v1/deliveries/:deliveryId',
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      const { rows: [d] } = await pool.query<DeliveryRow>(
        'SELECT * FROM deliveries WHERE id = $1',
        [req.params.deliveryId],
      );
      if (!d) {
        reply.code(404).send(errorBody('NOT_FOUND', 'Delivery not found', req.id));
        return;
      }
      if (role === 'courier' && d.courier_id !== userId) {
        reply.code(404).send(errorBody('NOT_FOUND', 'Delivery not found', req.id));
        return;
      }
      return formatDelivery(d);
    },
  );

  // POST /api/v1/deliveries/:deliveryId/start
  app.post<{ Params: { deliveryId: string } }>(
    '/api/v1/deliveries/:deliveryId/start',
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      if (role !== 'courier' && role !== 'admin') {
        reply.code(403).send(errorBody('FORBIDDEN', 'Courier role required', req.id));
        return;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const { rows: [d] } = await client.query<DeliveryRow>(
          'SELECT * FROM deliveries WHERE id = $1 FOR UPDATE',
          [req.params.deliveryId],
        );
        if (!d || (role === 'courier' && d.courier_id !== userId)) {
          await client.query('ROLLBACK');
          reply.code(404).send(errorBody('NOT_FOUND', 'Delivery not found', req.id));
          return;
        }

        // Idempotent: already IN_DELIVERY.
        if (d.state === 'IN_DELIVERY') {
          await client.query('ROLLBACK');
          return formatDelivery(d);
        }

        if (d.state !== 'ASSIGNED') {
          await client.query('ROLLBACK');
          reply.code(409).send(errorBody('INVALID_TRANSITION', `Cannot start from state ${d.state}`, req.id));
          return;
        }

        const { rows: [updated] } = await client.query<DeliveryRow>(
          `UPDATE deliveries SET state = 'IN_DELIVERY', started_at = now()
            WHERE id = $1 RETURNING *`,
          [d.id],
        );

        const { eventId, envelope } = buildEnvelope('DeliveryStarted', d.order_id, req.id, {
          deliveryId: d.id,
        });
        await client.query(
          'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
          [eventId, 'DeliveryStarted', 'delivery.started', JSON.stringify(envelope)],
        );

        await client.query('COMMIT');
        return formatDelivery(updated);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // POST /api/v1/deliveries/:deliveryId/end
  app.post<{ Params: { deliveryId: string } }>(
    '/api/v1/deliveries/:deliveryId/end',
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      if (role !== 'courier' && role !== 'admin') {
        reply.code(403).send(errorBody('FORBIDDEN', 'Courier role required', req.id));
        return;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const { rows: [d] } = await client.query<DeliveryRow>(
          'SELECT * FROM deliveries WHERE id = $1 FOR UPDATE',
          [req.params.deliveryId],
        );
        if (!d || (role === 'courier' && d.courier_id !== userId)) {
          await client.query('ROLLBACK');
          reply.code(404).send(errorBody('NOT_FOUND', 'Delivery not found', req.id));
          return;
        }

        if (d.state === 'DELIVERED') {
          await client.query('ROLLBACK');
          return formatDelivery(d);
        }

        if (d.state !== 'IN_DELIVERY') {
          await client.query('ROLLBACK');
          reply.code(409).send(errorBody('INVALID_TRANSITION', `Cannot end from state ${d.state}`, req.id));
          return;
        }

        const { rows: [updated] } = await client.query<DeliveryRow>(
          `UPDATE deliveries SET state = 'DELIVERED', ended_at = now()
            WHERE id = $1 RETURNING *`,
          [d.id],
        );
        await client.query(
          `UPDATE couriers SET status = 'FREE' WHERE id = $1`,
          [d.courier_id],
        );

        const { eventId, envelope } = buildEnvelope('DeliveryCompleted', d.order_id, req.id, {
          deliveryId: d.id,
          completedAt: new Date().toISOString(),
        });
        await client.query(
          'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
          [eventId, 'DeliveryCompleted', 'delivery.completed', JSON.stringify(envelope)],
        );

        await client.query('COMMIT');
        return formatDelivery(updated);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // POST /api/v1/deliveries/:deliveryId/problem
  app.post<{ Params: { deliveryId: string }; Body: { reason: string } }>(
    '/api/v1/deliveries/:deliveryId/problem',
    {
      schema: {
        body: {
          type: 'object',
          required: ['reason'],
          additionalProperties: false,
          properties: {
            reason: { type: 'string', minLength: 3, maxLength: 200 },
          },
        },
      },
    },
    async (req, reply) => {
      const { userId, role } = getUserContext(req);
      if (role !== 'courier' && role !== 'admin') {
        reply.code(403).send(errorBody('FORBIDDEN', 'Courier role required', req.id));
        return;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const { rows: [d] } = await client.query<DeliveryRow>(
          'SELECT * FROM deliveries WHERE id = $1 FOR UPDATE',
          [req.params.deliveryId],
        );
        if (!d || (role === 'courier' && d.courier_id !== userId)) {
          await client.query('ROLLBACK');
          reply.code(404).send(errorBody('NOT_FOUND', 'Delivery not found', req.id));
          return;
        }

        if (d.state === 'FAILED') {
          await client.query('ROLLBACK');
          return formatDelivery(d);
        }

        if (d.state !== 'IN_DELIVERY') {
          await client.query('ROLLBACK');
          reply.code(409).send(errorBody('INVALID_TRANSITION', `Cannot report problem from state ${d.state}`, req.id));
          return;
        }

        const { rows: [updated] } = await client.query<DeliveryRow>(
          `UPDATE deliveries SET state = 'FAILED', ended_at = now(), failure_reason = $2
            WHERE id = $1 RETURNING *`,
          [d.id, req.body.reason],
        );
        await client.query(
          `UPDATE couriers SET status = 'FREE' WHERE id = $1`,
          [d.courier_id],
        );

        const { eventId, envelope } = buildEnvelope('DeliveryFailed', d.order_id, req.id, {
          deliveryId: d.id,
          reason: req.body.reason,
        });
        await client.query(
          'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
          [eventId, 'DeliveryFailed', 'delivery.failed', JSON.stringify(envelope)],
        );

        await client.query('COMMIT');
        return formatDelivery(updated);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // GET /api/v1/couriers (admin only)
  app.get<{ Querystring: { page?: string; size?: string } }>(
    '/api/v1/couriers',
    async (req, reply) => {
      const { role } = getUserContext(req);
      if (role !== 'admin' && role !== 'staff') {
        reply.code(403).send(errorBody('FORBIDDEN', 'Admin role required', req.id));
        return;
      }
      const page = Math.max(0, Number(req.query.page ?? 0));
      const size = Math.min(100, Math.max(1, Number(req.query.size ?? 20)));

      const { rows } = await pool.query<{ id: string; name: string; phone: string | null; status: string }>(
        'SELECT id, name, phone, status FROM couriers ORDER BY name LIMIT $1 OFFSET $2',
        [size, page * size],
      );
      const { rows: [{ count }] } = await pool.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM couriers',
      );

      return {
        items: rows.map((c) => ({ courierId: c.id, name: c.name, phone: c.phone, status: c.status })),
        page,
        size,
        totalItems: Number(count),
      };
    },
  );

  // POST /api/v1/couriers (admin only)
  app.post<{ Body: { courierId: string; name: string; phone?: string } }>(
    '/api/v1/couriers',
    {
      schema: {
        body: {
          type: 'object',
          required: ['courierId', 'name'],
          additionalProperties: false,
          properties: {
            courierId: { type: 'string' },
            name: { type: 'string', minLength: 2, maxLength: 80 },
            phone: { type: 'string', pattern: '^\\+?[0-9 ]{8,20}$' },
          },
        },
      },
    },
    async (req, reply) => {
      const { role } = getUserContext(req);
      if (role !== 'admin') {
        reply.code(403).send(errorBody('FORBIDDEN', 'Admin role required', req.id));
        return;
      }

      try {
        await pool.query(
          'INSERT INTO couriers (id, name, phone) VALUES ($1, $2, $3)',
          [req.body.courierId, req.body.name, req.body.phone ?? null],
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          reply.code(409).send(errorBody('COURIER_EXISTS', 'Courier already registered', req.id));
          return;
        }
        throw err;
      }

      reply.code(201);
      return { courierId: req.body.courierId, name: req.body.name, phone: req.body.phone ?? null, status: 'FREE' };
    },
  );
}
