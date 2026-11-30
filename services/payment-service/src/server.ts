import { fileURLToPath } from 'node:url';
import { connectBroker, declareExchanges, declareQueue } from '@shop/common/broker';
import { consume } from '@shop/common/consumer';
import { createPool, databaseIsReachable, migrate } from '@shop/common/db';
import { createApp, onShutdown, schemas } from '@shop/common/http';
import { startOutboxRelay } from '@shop/common/relay';
import { createPayments } from './payments.ts';

const QUEUE = 'payment.events';
const PORT = Number(process.env.PORT ?? 3000);

const pool = createPool(); // role payment_svc, schema `payment`
const payments = createPayments(pool);

let brokerReady = () => false;
const app = createApp('payment-service', {
  database: () => databaseIsReachable(pool),
  broker: async () => brokerReady(),
});

// Read-only API (api/openapi/payment.yaml).
app.get<{ Querystring: { orderId: string } }>(
  '/api/v1/payments',
  {
    config: { roles: ['customer', 'admin'] },
    schema: {
      querystring: { type: 'object', required: ['orderId'], additionalProperties: false, properties: { orderId: schemas.uuid } },
    },
  },
  async (req) => payments.listForOrder(req.query.orderId, req.caller),
);

// ---------- Start ----------
await migrate(pool, 'payment', fileURLToPath(new URL('../migrations', import.meta.url)), (msg) => app.log.info({ migration: true }, msg));

const broker = await connectBroker(app.log);
brokerReady = broker.isConnected;
const relayChannel = await broker.connection.createConfirmChannel();
await declareExchanges(relayChannel);
const stopRelay = startOutboxRelay(pool, relayChannel, app.log);

const consumerChannel = await broker.connection.createConfirmChannel();
await declareQueue(consumerChannel, QUEUE, ['order.created', 'order.cancelled']);
await consume(
  consumerChannel,
  QUEUE,
  async (event) => {
    if (event.type === 'OrderCreated') return payments.onOrderCreated(event, app.log);
    if (event.type === 'OrderCancelled') return payments.onOrderCancelled(event, app.log);
    app.log.warn({ type: event.type, eventId: event.eventId }, 'unexpected event type, ignored');
  },
  app.log,
);

onShutdown(app, async () => stopRelay(), () => broker.close(), () => pool.end());
await app.listen({ host: '0.0.0.0', port: PORT });
