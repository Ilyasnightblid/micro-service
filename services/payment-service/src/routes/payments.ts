/**
 * Read-only payment API (api/openapi/payment.yaml).
 * GET /api/v1/payments?orderId= — owner customer (customerId recorded from OrderCreated) or admin.
 * An unknown order, or an order of another customer, gives 404.
 */

import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { allowRoles, callerOf, errorBody } from '@shop/common';

interface TransactionRow {
  id: string;
  order_id: string;
  customer_id: string;
  type: string;
  status: string;
  amount_cents: number;
  currency: string;
  attempts: number;
  failure_reason: string | null;
  created_at: Date;
}

export async function paymentRoutes(app: FastifyInstance, opts: { pool: pg.Pool }): Promise<void> {
  const { pool } = opts;

  app.get<{ Querystring: { orderId: string } }>(
    '/api/v1/payments',
    {
      preValidation: allowRoles(['customer', 'admin']),
      schema: {
        querystring: {
          type: 'object',
          required: ['orderId'],
          properties: { orderId: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (req, reply) => {
      const user = callerOf(req);

      const { rows } = await pool.query<TransactionRow>(
        `SELECT * FROM transactions
          WHERE order_id = $1 AND ($2::text IS NULL OR customer_id = $2)
          ORDER BY created_at, type`,
        [req.query.orderId, user.role === 'customer' ? user.userId : null],
      );
      if (rows.length === 0) {
        reply.code(404).send(errorBody('NOT_FOUND', 'No payment for this order', req.id));
        return;
      }
      return {
        items: rows.map((r) => ({
          transactionId: r.id,
          orderId: r.order_id,
          type: r.type,
          status: r.status,
          amountCents: r.amount_cents,
          currency: r.currency,
          attempts: r.attempts,
          ...(r.failure_reason ? { failureReason: r.failure_reason } : {}),
          createdAt: r.created_at.toISOString(),
        })),
      };
    },
  );
}
