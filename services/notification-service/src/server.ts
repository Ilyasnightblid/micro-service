/**
 * Notification-service entry point.
 * Stateless consumer: subscribes to all business events via RabbitMQ,
 * logs a structured JSON line per notification (channel, recipient role, order, event).
 * No database, no public API beyond health checks.
 */

import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setupMessaging, startConsumer } from './messaging.js';

const SERVICE = 'notification-service';
const PORT = Number(process.env.PORT ?? 3000);
const AMQP_URL = process.env.AMQP_URL ?? 'amqp://shop:shop_secret@localhost:5672';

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

// --- RabbitMQ ---
const { connection: amqpConn, channel } = await setupMessaging(AMQP_URL, app.log);
startConsumer(channel, app.log);

// --- Health checks ---
app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
app.get('/health/ready', { logLevel: 'silent' }, async () => ({ status: 'ready' }));

// --- Graceful shutdown ---
const shutdown = async () => {
  await app.close();
  try { await channel.close(); } catch { /* already closing */ }
  try { await amqpConn.close(); } catch { /* already closing */ }
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: PORT });
