/**
 * Catalog-service entry point: items, variants, stock and reservations.
 * Public: browse items (no token). Admin: create and update items. Internal: stock reservations.
 * Consumes OrderCancelled to release reserved stock.
 */

import Fastify, { LogController } from 'fastify';
import {
  serviceOptions, registerHttpBasics, registerAuth, connectMessaging, processedEventsDedup,
} from '@shop/common';
import { config } from './config.js';
import { createPool, runMigrations } from './db.js';
import { handleCatalogEvent, CATALOG_BINDINGS } from './event-handlers.js';
import { itemRoutes } from './routes/items.js';
import { stockRoutes } from './routes/stock.js';

const SERVICE = 'catalog-service';

const app = Fastify(serviceOptions(SERVICE, LogController));
const pool = createPool(config.databaseUrl);

await runMigrations(pool, 'migrations');

const messaging = await connectMessaging({
  url: config.amqpUrl,
  logger: app.log,
  queue: 'catalog.events',
  bindings: CATALOG_BINDINGS,
});

// Ready = database reachable. The broker is not required: during an outage events wait in the outbox and the
// queues, the connection is retried in the background (amqp_connected metric, BrokerDisconnected alert).
registerHttpBasics(app, SERVICE, async () => {
  await pool.query('SELECT 1');
  return true;
});
await registerAuth(app, {
  jwksUri: config.jwksUri,
  issuer: config.jwtIssuer,
  audience: config.jwtAudience,
  publicRoutes: ['GET /api/v1/items', 'GET /api/v1/items/:itemId'],
});
await app.register(itemRoutes, { pool });
await app.register(stockRoutes, { pool });

await messaging.consume((event) => handleCatalogEvent(event, pool, app.log), processedEventsDedup(pool));

const shutdown = async () => {
  await app.close();
  await messaging.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: config.port });
