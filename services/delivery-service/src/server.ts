/**
 * Delivery-service entry point: couriers, automatic assignment and delivery progress.
 * Consumes OrderReady and OrderCancelled; publishes CourierAssigned and Delivery* through the outbox.
 */

import Fastify, { LogController } from 'fastify';
import {
  serviceOptions, registerHttpBasics, registerAuth, connectMessaging, processedEventsDedup,
} from '@shop/common';
import { config } from './config.js';
import { createPool, runMigrations } from './db.js';
import { handleDeliveryEvent, DELIVERY_BINDINGS } from './event-handlers.js';
import { deliveryRoutes } from './routes/deliveries.js';
import { runAssignmentSweep } from './assignment.js';
import { assignments, registerStateGauges } from './metrics.js';

const SERVICE = 'delivery-service';
const SWEEP_INTERVAL_MS = 5000;

const app = Fastify(serviceOptions(SERVICE, LogController));
const pool = createPool(config.databaseUrl);

await runMigrations(pool, 'migrations');

const messaging = await connectMessaging({
  url: config.amqpUrl,
  logger: app.log,
  queue: 'delivery.events',
  bindings: DELIVERY_BINDINGS,
});

// Ready = database reachable. The broker is not required: during an outage events wait in the outbox and the
// queues, the connection is retried in the background (amqp_connected metric, BrokerDisconnected alert).
registerHttpBasics(app, SERVICE, async () => {
  await pool.query('SELECT 1');
  return true;
});
registerStateGauges(pool);
await registerAuth(app, { jwksUri: config.jwksUri, issuer: config.jwtIssuer, audience: config.jwtAudience });
await app.register(deliveryRoutes, { pool });

messaging.startOutboxRelay(pool);
await messaging.consume((event) => handleDeliveryEvent(event, pool, app.log), processedEventsDedup(pool));

// Safety net for waiting orders (see runAssignmentSweep).
let sweeping = false;
const sweepTimer = setInterval(() => {
  if (sweeping) return;
  sweeping = true;
  runAssignmentSweep(pool, app.log)
    .then((made) => { if (made > 0) assignments.inc(made); })
    .catch((err) => app.log.error({ err }, 'Assignment sweep failed'))
    .finally(() => { sweeping = false; });
}, SWEEP_INTERVAL_MS);

const shutdown = async () => {
  clearInterval(sweepTimer);
  await app.close();
  await messaging.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: config.port });
