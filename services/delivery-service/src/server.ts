/**
 * Delivery-service entry point.
 * Manages courier assignments and delivery lifecycle.
 * Consumes: OrderReady, OrderCancelled.
 * Produces: CourierAssigned, DeliveryStarted, DeliveryCompleted, DeliveryFailed (via outbox).
 */

import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { createPool, runMigrations } from './db.js';
import { setupMessaging, startOutboxRelay, startConsumer } from './messaging.js';
import { handleDeliveryEvent } from './event-handlers.js';
import { deliveryRoutes } from './routes/deliveries.js';
import { registerAuth } from '@shop/common';

const SERVICE = 'delivery-service';
const __dirname = dirname(fileURLToPath(import.meta.url));

const app = Fastify({
  logger: { base: { service: SERVICE, instance: hostname() } },
  requestIdHeader: false,
  genReqId: (req) => {
    const id = req.headers['x-correlation-id'];
    return typeof id === 'string' && /^[\w.-]{1,64}$/.test(id) ? id : randomUUID();
  },
  requestIdLogLabel: 'correlationId',
});

// Echo correlation id on every response.
app.addHook('onSend', async (req, reply) => {
  reply.header('x-correlation-id', req.id);
});

// --- Database ---
const pool = createPool(config.databaseUrl);
await runMigrations(pool, join(__dirname, '..', 'migrations'));

// --- RabbitMQ ---
const { connection: amqpConn, channel } = await setupMessaging(config.amqpUrl, app.log);
const relayTimer = startOutboxRelay(channel, pool, app.log);
startConsumer(channel, pool, handleDeliveryEvent, app.log);

// --- JWT authentication ---
await registerAuth(app, { jwksUri: config.jwksUri, issuer: config.jwtIssuer });

// --- HTTP routes ---
await deliveryRoutes(app, { pool });

// --- Health checks ---
app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
app.get('/health/ready', { logLevel: 'silent' }, async () => {
  await pool.query('SELECT 1');
  return { status: 'ready' };
});

// --- Graceful shutdown ---
const shutdown = async () => {
  clearInterval(relayTimer);
  await app.close();
  try { await channel.close(); } catch { /* already closing */ }
  try { await amqpConn.close(); } catch { /* already closing */ }
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: config.port });
