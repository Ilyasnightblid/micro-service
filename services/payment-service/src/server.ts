/**
 * Payment-service entry point: charges and refunds with the (simulated) provider.
 * Consumes OrderCreated (charge) and OrderCancelled (refund); read-only HTTP API.
 */

import Fastify, { LogController } from 'fastify';
import {
  serviceOptions, registerHttpBasics, registerAuth, connectMessaging, processedEventsDedup,
} from '@shop/common';
import { config } from './config.js';
import { createPool, runMigrations } from './db.js';
import { handlePaymentEvent, PAYMENT_BINDINGS } from './event-handlers.js';
import { paymentRoutes } from './routes/payments.js';

const SERVICE = 'payment-service';

const app = Fastify(serviceOptions(SERVICE, LogController));
const pool = createPool(config.databaseUrl);

await runMigrations(pool, 'migrations');

const messaging = await connectMessaging({
  url: config.amqpUrl,
  logger: app.log,
  queue: 'payment.events',
  bindings: PAYMENT_BINDINGS,
});

// Ready = database reachable. The broker is not required: during an outage events wait in the outbox and the
// queues, the connection is retried in the background (amqp_connected metric, BrokerDisconnected alert).
registerHttpBasics(app, SERVICE, async () => {
  await pool.query('SELECT 1');
  return true;
});
await registerAuth(app, { jwksUri: config.jwksUri, issuer: config.jwtIssuer, audience: config.jwtAudience });
await app.register(paymentRoutes, { pool });

messaging.startOutboxRelay(pool);
await messaging.consume((event) => handlePaymentEvent(event, pool, app.log), processedEventsDedup(pool));

const shutdown = async () => {
  await app.close();
  await messaging.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: config.port });
