/**
 * Notification-service entry point: stateless consumer of every customer-facing event.
 * Each event produces one simulated alert (structured JSON log line). No database, no public API:
 * only /health/live, /health/ready (broker connected) and /metrics on the backend network.
 */

import Fastify, { LogController } from 'fastify';
import { serviceOptions, registerHttpBasics, connectMessaging } from '@shop/common';
import { notify, RecentIds, NOTIFICATION_BINDINGS } from './notifications.js';

const SERVICE = 'notification-service';
const PORT = Number(process.env.PORT ?? 3000);
const AMQP_URL = process.env.AMQP_URL ?? 'amqp://shop:shop_secret@localhost:5672';

const app = Fastify(serviceOptions(SERVICE, LogController));

const messaging = await connectMessaging({
  url: AMQP_URL,
  logger: app.log,
  queue: 'notification.events',
  bindings: NOTIFICATION_BINDINGS,
});
registerHttpBasics(app, SERVICE, async () => messaging.isConnected());

const recent = new RecentIds(10_000);
await messaging.consume(
  async (event) => notify(event, app.log.child({ correlationId: event.correlationId })),
  async (event) => recent.seen(event.eventId),
);

const shutdown = async () => {
  await app.close();
  await messaging.close();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: PORT });
