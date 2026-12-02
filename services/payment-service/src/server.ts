/**
 * Payment-service entry point.
 * Consumes OrderCreated (charge) and OrderCancelled (refund).
 * Read-only HTTP API: list transactions for an order.
 */

import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { config } from './config.js';
import { createPool, runMigrations } from './db.js';
import { setupMessaging, startOutboxRelay, startConsumer } from './messaging.js';
import { handlePaymentEvent } from './event-handlers.js';
import { errorBody } from './errors.js';
import { registerAuth } from '@shop/common';

const SERVICE = 'payment-service';

const app = Fastify({
  logger: { base: { service: SERVICE, instance: hostname() } },
  requestIdHeader: false,
  genReqId: (req) => {
    const id = req.headers['x-correlation-id'];
    return typeof id === 'string' && /^[\w.-]{1,64}$/.test(id) ? id : randomUUID();
  },
  requestIdLogLabel: 'correlationId',
});

app.addHook('onSend', async (req, reply) => {
  reply.header('x-correlation-id', req.id);
});

app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
  const statusCode = err.statusCode ?? 500;
  if (statusCode >= 500) app.log.error(err);
  reply.code(statusCode).send(errorBody(
    statusCode >= 500 ? 'INTERNAL_ERROR' : (err.code ?? 'UNKNOWN'),
    statusCode >= 500 ? 'Internal server error' : err.message,
    req.id,
  ));
});

const pool = createPool(config.databaseUrl);

app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
app.get('/health/ready', { logLevel: 'silent' }, async (_req, reply) => {
  try {
    await pool.query('SELECT 1');
    return { status: 'ready' };
  } catch {
    reply.code(503);
    return { status: 'not_ready' };
  }
});

await registerAuth(app, { jwksUri: config.jwksUri, issuer: config.jwtIssuer });

// GET /api/v1/payments?orderId=...
app.get<{ Querystring: { orderId?: string } }>(
  '/api/v1/payments',
  async (req, reply) => {
    const orderId = req.query.orderId;
    if (!orderId) {
      reply.code(400).send(errorBody('VALIDATION_ERROR', 'orderId query parameter required', req.id));
      return;
    }

    const { rows } = await pool.query<{
      id: string;
      order_id: string;
      type: string;
      status: string;
      amount_cents: number;
      currency: string;
      attempts: number;
      failure_reason: string | null;
      created_at: Date;
    }>(
      `SELECT id, order_id, type, status, amount_cents, currency, attempts, failure_reason, created_at
         FROM transactions WHERE order_id = $1 ORDER BY created_at ASC`,
      [orderId],
    );

    return {
      items: rows.map((r) => ({
        transactionId: r.id,
        orderId: r.order_id,
        type: r.type,
        status: r.status,
        amountCents: r.amount_cents,
        currency: r.currency,
        attempts: r.attempts,
        failureReason: r.failure_reason,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
);

// Run migrations, then start messaging and HTTP.
await runMigrations(pool, 'migrations');

const { connection: amqpConn, channel: amqpChannel } = await setupMessaging(config.amqpUrl, app.log);
const relayTimer = startOutboxRelay(amqpChannel, pool, app.log);
startConsumer(amqpChannel, pool, handlePaymentEvent, app.log);

const shutdown = async () => {
  clearInterval(relayTimer);
  await amqpChannel.close().catch(() => {});
  await amqpConn.close().catch(() => {});
  await app.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: config.port });
