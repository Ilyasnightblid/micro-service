import { fileURLToPath } from 'node:url';
import { connectBroker, declareExchanges, declareQueue } from '@shop/common/broker';
import { consume } from '@shop/common/consumer';
import { createPool, databaseIsReachable, migrate } from '@shop/common/db';
import { createApp, onShutdown, schemas } from '@shop/common/http';
import { startOutboxRelay } from '@shop/common/relay';
import { createDeliveries } from './deliveries.ts';
import { DELIVERY_STATES, type CourierAction, type DeliveryState } from './transitions.ts';

const QUEUE = 'delivery.events';
const PORT = Number(process.env.PORT ?? 3000);

const pool = createPool(); // role delivery_svc, schema `delivery`
const deliveries = createDeliveries(pool);

let brokerReady = () => false;
const app = createApp('delivery-service', {
  database: () => databaseIsReachable(pool),
  broker: async () => brokerReady(),
});

// ---------- Routes (api/openapi/delivery.yaml) ----------
const deliveryIdParams = { type: 'object', required: ['deliveryId'], properties: { deliveryId: schemas.uuid } } as const;
type DeliveryIdParams = { Params: { deliveryId: string } };

app.get<{ Querystring: { state?: DeliveryState; page: number; size: number } }>(
  '/api/v1/deliveries/mine',
  {
    config: { roles: ['courier'] },
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { state: { type: 'string', enum: [...DELIVERY_STATES] }, page: schemas.page, size: schemas.size },
      },
    },
  },
  async (req) => deliveries.listMine(req.caller, req.query),
);

app.get<DeliveryIdParams>(
  '/api/v1/deliveries/:deliveryId',
  { config: { roles: ['courier', 'staff', 'admin'] }, schema: { params: deliveryIdParams } },
  async (req) => deliveries.getDelivery(req.params.deliveryId, req.caller),
);

function courierAction(action: CourierAction, body?: object) {
  app.post<DeliveryIdParams & { Body: { reason?: string } | undefined }>(
    `/api/v1/deliveries/:deliveryId/${action}`,
    { config: { roles: ['courier'] }, schema: body ? { params: deliveryIdParams, body } : { params: deliveryIdParams } },
    async (req) => deliveries.act(req.params.deliveryId, action, req.caller, req.body?.reason, req.id),
  );
}
courierAction('start');
courierAction('end');
courierAction('problem', {
  type: 'object',
  required: ['reason'],
  additionalProperties: false,
  properties: { reason: { type: 'string', minLength: 3, maxLength: 200 } },
});

app.get<{ Querystring: { page: number; size: number } }>(
  '/api/v1/couriers',
  {
    config: { roles: ['admin'] },
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { page: schemas.page, size: schemas.size } } },
  },
  async (req) => deliveries.listCouriers(req.query),
);

app.post<{ Body: { courierId: string; name: string; phone?: string } }>(
  '/api/v1/couriers',
  {
    config: { roles: ['admin'] },
    schema: {
      body: {
        type: 'object',
        required: ['courierId', 'name'],
        additionalProperties: false,
        properties: {
          courierId: { type: 'string', minLength: 1, maxLength: 64 },
          name: { type: 'string', minLength: 2, maxLength: 80 },
          phone: { type: 'string', pattern: '^\\+?[0-9 ]{8,20}$' },
        },
      },
    },
  },
  async (req, reply) => reply.status(201).send(await deliveries.registerCourier(req.body)),
);

// ---------- Start ----------
await migrate(pool, 'delivery', fileURLToPath(new URL('../migrations', import.meta.url)), (msg) => app.log.info({ migration: true }, msg));

const broker = await connectBroker(app.log);
brokerReady = broker.isConnected;
const relayChannel = await broker.connection.createConfirmChannel();
await declareExchanges(relayChannel);
const stopRelay = startOutboxRelay(pool, relayChannel, app.log);

const consumerChannel = await broker.connection.createConfirmChannel();
await declareQueue(consumerChannel, QUEUE, ['order.ready', 'order.cancelled']);
await consume(
  consumerChannel,
  QUEUE,
  async (event) => {
    if (event.type === 'OrderReady') return deliveries.onOrderReady(event, app.log);
    if (event.type === 'OrderCancelled') return deliveries.onOrderCancelled(event, app.log);
    app.log.warn({ type: event.type, eventId: event.eventId }, 'unexpected event type, ignored');
  },
  app.log,
);

onShutdown(app, async () => stopRelay(), () => broker.close(), () => pool.end());
await app.listen({ host: '0.0.0.0', port: PORT });
