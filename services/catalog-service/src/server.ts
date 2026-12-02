/**
 * Catalog-service entry point.
 * Public: browse items. Internal: stock reservations.
 * Consumes OrderCancelled to release reserved stock.
 */

import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { config } from './config.js';
import { createPool, runMigrations } from './db.js';
import { setupMessaging, startConsumer } from './messaging.js';
import { handleCatalogEvent } from './event-handlers.js';
import { itemRoutes } from './routes/items.js';
import { stockRoutes } from './routes/stock.js';
import { errorBody } from './errors.js';
import { registerAuth } from '@shop/common';

const SERVICE = 'catalog-service';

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

app.setErrorHandler((err: Error & { validation?: { instancePath?: string; params?: Record<string, string>; message?: string }[]; statusCode?: number; code?: string }, req, reply) => {
  if (err.validation) {
    reply.code(400).send(errorBody(
      'VALIDATION_ERROR',
      'Invalid request',
      req.id,
      err.validation.map((v) => ({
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

await app.register(itemRoutes, { pool });
await app.register(stockRoutes, { pool });

await runMigrations(pool, 'migrations');

const { connection: amqpConn, channel: amqpChannel } = await setupMessaging(config.amqpUrl, app.log);
startConsumer(amqpChannel, pool, handleCatalogEvent, app.log);

const shutdown = async () => {
  await amqpChannel.close().catch(() => {});
  await amqpConn.close().catch(() => {});
  await app.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: config.port });
