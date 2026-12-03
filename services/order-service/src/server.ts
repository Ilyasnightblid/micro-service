/**
 * Order-service entry point: the only owner of the order state (ADR-01).
 * Startup: migrations, RabbitMQ topology, HTTP routes; then the outbox relay and the order.events consumer.
 */

import Fastify, { LogController } from 'fastify';
import {
  serviceOptions, registerHttpBasics, registerAuth, connectMessaging, processedEventsDedup,
} from '@shop/common';
import { config } from './config.js';
import { createPool, runMigrations } from './db.js';
import { orderRoutes } from './routes/orders.js';
import { handleOrderEvent, ORDER_BINDINGS } from './event-handlers.js';

const SERVICE = 'order-service';

const app = Fastify(serviceOptions(SERVICE, LogController));
const pool = createPool(config.databaseUrl);

// Migrations take an advisory lock, so two replicas starting together apply them once.
await runMigrations(pool, 'migrations');

const messaging = await connectMessaging({
  url: config.amqpUrl,
  logger: app.log,
  queue: 'order.events',
  bindings: ORDER_BINDINGS,
});

// Ready = database reachable. The broker is not required: during an outage events wait in the outbox and the
// queues, the connection is retried in the background (amqp_connected metric, BrokerDisconnected alert).
registerHttpBasics(app, SERVICE, async () => {
  await pool.query('SELECT 1');
  return true;
});
await registerAuth(app, { jwksUri: config.jwksUri, issuer: config.jwtIssuer, audience: config.jwtAudience });
await app.register(orderRoutes, { pool });

messaging.startOutboxRelay(pool);
await messaging.consume((event) => handleOrderEvent(event, pool, app.log), processedEventsDedup(pool));

// Graceful shutdown: stop taking requests, then messages, then close the pool.
const shutdown = async () => {
  await app.close();
  await messaging.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: config.port });
