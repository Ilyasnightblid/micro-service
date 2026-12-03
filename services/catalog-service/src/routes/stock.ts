/**
 * Internal stock reservation: POST /internal/v1/stock/reservations (api/openapi/catalog.yaml).
 * Called by the order-service only, on the backend network (not routed by Traefik, so no token).
 * All or nothing: if one line is short, nothing is reserved (409 OUT_OF_STOCK); unknown variant: 400.
 * Idempotent by orderId (UNIQUE reservations.order_id): a repeated call returns the existing reservation (200).
 * Stock never becomes negative (conditional decrement + CHECK stock >= 0, invariant I4).
 */

import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { errorBody } from '@shop/common';
import { reservations } from '../metrics.js';

interface LineInput {
  variantId: string;
  quantity: number;
}

const reserveSchema = {
  type: 'object',
  required: ['orderId', 'lines'],
  additionalProperties: false,
  properties: {
    orderId: { type: 'string', format: 'uuid' },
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
  },
} as const;

/** Existing reservation of an order, in the response format, or null. */
async function findReservation(db: pg.Pool, orderId: string) {
  const { rows: [r] } = await db.query<{ id: string; order_id: string; total_cents: number; status: string }>(
    'SELECT id, order_id, total_cents, status FROM reservations WHERE order_id = $1',
    [orderId],
  );
  if (!r) return null;
  const { rows: lines } = await db.query<{ variant_id: string; quantity: number; unit_price_cents: number }>(
    'SELECT variant_id, quantity, unit_price_cents FROM reservation_lines WHERE reservation_id = $1 ORDER BY variant_id',
    [r.id],
  );
  return {
    reservationId: r.id,
    orderId: r.order_id,
    lines: lines.map((l) => ({ variantId: l.variant_id, quantity: l.quantity, unitPriceCents: l.unit_price_cents })),
    totalCents: r.total_cents,
    status: r.status,
  };
}

export async function stockRoutes(app: FastifyInstance, opts: { pool: pg.Pool }): Promise<void> {
  const { pool } = opts;

  app.post<{ Body: { orderId: string; lines: LineInput[] } }>(
    '/internal/v1/stock/reservations',
    { schema: { body: reserveSchema } },
    async (req, reply) => {
      const { orderId, lines } = req.body;

      const existing = await findReservation(pool, orderId);
      if (existing) {
        reservations.inc({ result: 'replayed' });
        return existing;
      }
      if (new Set(lines.map((l) => l.variantId)).size !== lines.length) {
        reply.code(400).send(errorBody('VALIDATION_ERROR', 'Each variant may appear only once', req.id));
        return;
      }

      // Lock variants in a fixed order so that two concurrent reservations cannot deadlock.
      const sorted = [...lines].sort((a, b) => a.variantId.localeCompare(b.variantId));
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const prices = new Map<string, number>();
        for (const line of sorted) {
          const { rows: [reserved] } = await client.query<{ price_cents: number }>(
            `UPDATE variants SET stock = stock - $2
               FROM items
              WHERE variants.variant_id = $1 AND variants.item_id = items.id AND variants.stock >= $2
              RETURNING items.price_cents`,
            [line.variantId, line.quantity],
          );
          if (!reserved) {
            const { rows: [variant] } = await client.query<{ stock: number }>(
              'SELECT stock FROM variants WHERE variant_id = $1',
              [line.variantId],
            );
            await client.query('ROLLBACK');
            if (!variant) {
              reservations.inc({ result: 'unknown_variant' });
              reply.code(400).send(errorBody('VALIDATION_ERROR', `Unknown variant ${line.variantId}`, req.id,
                [{ field: 'lines.variantId', message: `unknown variant ${line.variantId}` }]));
            } else {
              reservations.inc({ result: 'out_of_stock' });
              reply.code(409).send(errorBody('OUT_OF_STOCK', `${line.variantId}: ${variant.stock} left`, req.id));
            }
            return;
          }
          prices.set(line.variantId, reserved.price_cents);
        }

        const priced = lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity, unitPriceCents: prices.get(l.variantId)! }));
        const totalCents = priced.reduce((sum, l) => sum + l.quantity * l.unitPriceCents, 0);
        const { rows: [{ id: reservationId }] } = await client.query<{ id: string }>(
          'INSERT INTO reservations (order_id, total_cents) VALUES ($1, $2) RETURNING id',
          [orderId, totalCents],
        );
        for (const l of priced) {
          await client.query(
            'INSERT INTO reservation_lines (reservation_id, variant_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4)',
            [reservationId, l.variantId, l.quantity, l.unitPriceCents],
          );
        }
        await client.query('COMMIT');

        reservations.inc({ result: 'reserved' });
        reply.code(201);
        return { reservationId, orderId, lines: priced, totalCents, status: 'RESERVED' };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        // A concurrent call for the same orderId committed first: return its reservation.
        if ((err as { code?: string }).code === '23505') {
          const winner = await findReservation(pool, orderId);
          if (winner) {
            reservations.inc({ result: 'replayed' });
            return winner;
          }
        }
        throw err;
      } finally {
        client.release();
      }
    },
  );
}
