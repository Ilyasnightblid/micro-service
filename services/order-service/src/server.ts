/**
 * Order-service entry point.
 * Sets up Fastify, connects to PostgreSQL, runs migrations, and starts listening.
 */

import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { config } from './config.js';
import { createPool, runMigrations } from './db.js';
import { orderRoutes } from './routes/orders.js';
import { errorBody } from './errors.js';
import { setupMessaging, startOutboxRelay, startConsumer } from './messaging.js';
import { handleOrderEvent } from './event-handlers.js';
import { registerAuth } from '@shop/common';

const SERVICE = 'order-service';

const app = Fastify({
  logger: { base: { service: SERVICE, instance: hostname() } },
  // Correlation id: reuse a valid X-Correlation-Id from the caller, otherwise generate one.
  requestIdHeader: false,
  genReqId: (req) => {
    const id = req.headers['x-correlation-id'];
    return typeof id === 'string' && /^[\w.-]{1,64}$/.test(id) ? id : randomUUID();
  },
  requestIdLogLabel: 'correlationId',
});

// Echo the correlation id on every response.
app.addHook('onSend', async (req, reply) => {
  reply.header('x-correlation-id', req.id);
});

// Consistent error format matching the OpenAPI Error schema.
app.setErrorHandler((err: Error & { validation?: { instancePath?: string; params?: Record<string, string>; message?: string }[]; statusCode?: number; code?: string }, req, reply) => {
  if (err.validation) {
    reply.code(400).send(errorBody(
      'VALIDATION_ERROR',
      'Invalid request',
      req.id,
      err.validation.map((v: { instancePath?: string; params?: Record<string, string>; message?: string }) => ({
        field: v.instancePath?.replace(/^\//, '').replace(/\//g, '.') ?? v.params?.missingProperty ?? 'unknown',
        message: v.message ?? 'Invalid',
      })),
    ));
    return;
  }
  const statusCode = err.statusCode ?? 500;
  if (statusCode >= 500) app.log.error(err);
  reply.code(statusCode).send(errorBody(
    statusCode >= 500 ? 'INTERNAL_ERROR' : (err.code ?? 'UNKNOWN'),
    statusCode >= 500 ? 'Internal server error' : err.message,
    req.id,
  ));
});

// Database pool.
const pool = createPool(config.databaseUrl);

// Liveness: the process answers.
app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));

// Readiness: the database is reachable.
app.get('/health/ready', { logLevel: 'silent' }, async (_req, reply) => {
  try {
    await pool.query('SELECT 1');
    return { status: 'ready' };
  } catch {
    reply.code(503);
    return { status: 'not_ready' };
  }
});

// JWT authentication (ADR-06: each service validates the token).
await registerAuth(app, { jwksUri: config.jwksUri, issuer: config.jwtIssuer });

// Order routes (Fastify plugin).
await app.register(orderRoutes, { pool });

// Run migrations, then start messaging and HTTP.
await runMigrations(pool, 'migrations');

const { connection: amqpConn, channel: amqpChannel } = await setupMessaging(config.amqpUrl, app.log);
const relayTimer = startOutboxRelay(amqpChannel, pool, app.log);
startConsumer(amqpChannel, pool, handleOrderEvent, app.log);

// Graceful shutdown.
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
