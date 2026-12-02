/**
 * Internal stock reservation endpoint.
 * POST /internal/v1/stock/reservations — called by order-service only.
 * All-or-nothing: if one variant is short, nothing is reserved (409 OUT_OF_STOCK).
 * Idempotent by orderId (UNIQUE constraint on reservations.order_id).
 */

import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { errorBody } from '../errors.js';

interface LineInput {
  variantId: string;
  quantity: number;
}

const reserveSchema = {
  type: 'object',
  required: ['orderId', 'lines'],
  additionalProperties: false,
  properties: {
    orderId: { type: 'string' },
    lines: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        type: 'object',
        required: ['variantId', 'quantity'],
        additionalProperties: false,
        properties: {
          variantId: { type: 'string' },
          quantity: { type: 'integer', minimum: 1, maximum: 10 },
        },
      },
    },
  },
} as const;

export async function stockRoutes(
  app: FastifyInstance,
  opts: { pool: pg.Pool },
): Promise<void> {
  const { pool } = opts;

  app.post<{ Body: { orderId: string; lines: LineInput[] } }>(
    '/internal/v1/stock/reservations',
    { schema: { body: reserveSchema } },
    async (req, reply) => {
      const { orderId, lines } = req.body;

      // Idempotent: check if reservation already exists for this orderId.
      const { rows: [existing] } = await pool.query<{
        id: string;
        order_id: string;
        total_cents: number;
        status: string;
      }>(
        'SELECT id, order_id, total_cents, status FROM reservations WHERE order_id = $1',
        [orderId],
      );

      if (existing) {
        const { rows: existingLines } = await pool.query<{
          variant_id: string;
          quantity: number;
          unit_price_cents: number;
        }>(
          'SELECT variant_id, quantity, unit_price_cents FROM reservation_lines WHERE reservation_id = $1',
          [existing.id],
        );
        return {
          reservationId: existing.id,
          orderId: existing.order_id,
          lines: existingLines.map((l) => ({
            variantId: l.variant_id,
            quantity: l.quantity,
            unitPriceCents: l.unit_price_cents,
          })),
          totalCents: existing.total_cents,
          status: existing.status,
        };
      }

      // All-or-nothing reservation in a single transaction.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const pricedLines: { variantId: string; quantity: number; unitPriceCents: number }[] = [];

        for (const line of lines) {
          // Decrement stock atomically; fails if insufficient.
          const { rows: [variant] } = await client.query<{ price_cents: number }>(
            `UPDATE variants SET stock = stock - $2
               FROM items
              WHERE variants.variant_id = $1
                AND variants.item_id = items.id
                AND variants.stock >= $2
              RETURNING items.price_cents`,
            [line.variantId, line.quantity],
          );

          if (!variant) {
            await client.query('ROLLBACK');
            reply.code(409).send(errorBody(
              'OUT_OF_STOCK',
              `Insufficient stock for variant ${line.variantId}`,
              req.id,
            ));
            return;
          }

          pricedLines.push({
            variantId: line.variantId,
            quantity: line.quantity,
            unitPriceCents: variant.price_cents,
          });
        }

        const totalCents = pricedLines.reduce(
          (sum, l) => sum + l.quantity * l.unitPriceCents, 0,
        );

        const reservationId = randomUUID();
        await client.query(
          `INSERT INTO reservations (id, order_id, total_cents)
           VALUES ($1, $2, $3)`,
          [reservationId, orderId, totalCents],
        );

        for (const line of pricedLines) {
          await client.query(
            `INSERT INTO reservation_lines (reservation_id, variant_id, quantity, unit_price_cents)
             VALUES ($1, $2, $3, $4)`,
            [reservationId, line.variantId, line.quantity, line.unitPriceCents],
          );
        }

        await client.query('COMMIT');

        reply.code(201);
        return {
          reservationId,
          orderId,
          lines: pricedLines,
          totalCents,
          status: 'RESERVED',
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        // Unique-constraint race: another request won.
        if ((err as { code?: string }).code === '23505') {
          const { rows: [dup] } = await pool.query<{
            id: string;
            order_id: string;
            total_cents: number;
            status: string;
          }>(
            'SELECT id, order_id, total_cents, status FROM reservations WHERE order_id = $1',
            [orderId],
          );
          if (dup) {
            const { rows: dupLines } = await pool.query<{
              variant_id: string;
              quantity: number;
              unit_price_cents: number;
            }>(
              'SELECT variant_id, quantity, unit_price_cents FROM reservation_lines WHERE reservation_id = $1',
              [dup.id],
            );
            return {
              reservationId: dup.id,
              orderId: dup.order_id,
              lines: dupLines.map((l) => ({
                variantId: l.variant_id,
                quantity: l.quantity,
                unitPriceCents: l.unit_price_cents,
              })),
              totalCents: dup.total_cents,
              status: dup.status,
            };
          }
        }
        throw err;
      } finally {
        client.release();
      }
    },
  );
}
