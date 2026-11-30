import { connectBroker, declareExchanges, declareQueue } from '@shop/common/broker';
import { consume } from '@shop/common/consumer';
import { databaseIsReachable } from '@shop/common/db';
import { createApp, onShutdown, schemas } from '@shop/common/http';
import { startOutboxRelay } from '@shop/common/relay';
import { migrate, pool } from './db.ts';
import { applyEvent, createOrder, EVENT_ACTIONS, getOrder, listOrders, transition, type CreateOrderInput, type HttpAction } from './orders.ts';
import { ORDER_STATES, type OrderState, type Role } from './stateMachine.ts';

const QUEUE = 'order.events';
const PORT = Number(process.env.PORT ?? 3000);

let brokerReady = () => false;
const app = createApp('order-service', {
  database: () => databaseIsReachable(pool),
  broker: async () => brokerReady(),
});

// ---------- Schemas (api/openapi/order.yaml) ----------
const address = {
  type: 'object',
  required: ['street', 'postalCode', 'city'],
  additionalProperties: false,
  properties: {
    street: { type: 'string', minLength: 3, maxLength: 120 },
    postalCode: { type: 'string', pattern: '^[0-9]{5}$' },
    city: { type: 'string', minLength: 1, maxLength: 80 },
  },
} as const;

const createOrderBody = {
  type: 'object',
  required: ['lines', 'deliveryAddress'],
  additionalProperties: false,
  properties: {
    lines: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        type: 'object',
        required: ['variantId', 'quantity'],
        additionalProperties: false,
        properties: {
          variantId: { type: 'string', minLength: 1, maxLength: 40 },
          quantity: { type: 'integer', minimum: 1, maximum: 10 },
        },
      },
    },
    deliveryAddress: address,
  },
} as const;

const orderIdParams = { type: 'object', required: ['orderId'], properties: { orderId: schemas.uuid } } as const;

// ---------- Routes ----------
type OrderIdParams = { Params: { orderId: string } };

app.post<{ Body: CreateOrderInput; Headers: { 'idempotency-key': string } }>(
  '/api/v1/orders',
  {
    config: { roles: ['customer'] },
    schema: {
      headers: { type: 'object', required: ['idempotency-key'], properties: { 'idempotency-key': schemas.uuid } },
      body: createOrderBody,
    },
  },
  async (req, reply) => {
    const summary = await createOrder(req.caller, req.headers['idempotency-key'], req.body, req.id);
    return reply.status(201).header('location', `/api/v1/orders/${summary.orderId}`).send(summary);
  },
);

app.get<{ Querystring: { status?: OrderState; page: number; size: number } }>(
  '/api/v1/orders',
  {
    config: { roles: ['customer', 'staff', 'admin'] },
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { status: { type: 'string', enum: [...ORDER_STATES] }, page: schemas.page, size: schemas.size },
      },
    },
  },
  async (req) => listOrders(req.caller, req.query),
);

app.get<OrderIdParams>(
  '/api/v1/orders/:orderId',
  { config: { roles: ['customer', 'staff', 'admin'] }, schema: { params: orderIdParams } },
  async (req) => getOrder(req.params.orderId, req.caller),
);

function transitionRoute(action: HttpAction, roles: readonly Role[], body?: object) {
  app.post<OrderIdParams & { Body: { reason?: string } | undefined }>(
    `/api/v1/orders/:orderId/${action}`,
    { config: { roles }, schema: body ? { params: orderIdParams, body } : { params: orderIdParams } },
    async (req) => transition(req.params.orderId, action, req.caller, req.body?.reason, req.id),
  );
}

transitionRoute('accept', ['staff']);
transitionRoute('ready', ['staff']);
transitionRoute('reject', ['staff'], {
  type: 'object',
  required: ['reason'],
  additionalProperties: false,
  properties: { reason: { type: 'string', minLength: 3, maxLength: 200 } },
});
transitionRoute('cancel', ['customer', 'admin'], {
  type: 'object',
  additionalProperties: false,
  properties: { reason: { type: 'string', maxLength: 200 } },
});

// ---------- Start ----------
await migrate((msg) => app.log.info({ migration: true }, msg));

const broker = await connectBroker(app.log);
brokerReady = broker.isConnected;
const relayChannel = await broker.connection.createConfirmChannel();
await declareExchanges(relayChannel);
const stopRelay = startOutboxRelay(pool, relayChannel, app.log);

const consumerChannel = await broker.connection.createConfirmChannel();
await declareQueue(consumerChannel, QUEUE, Object.keys(EVENT_ACTIONS));
await consume(consumerChannel, QUEUE, (event) => applyEvent(event, app.log), app.log);

onShutdown(app, async () => stopRelay(), () => broker.close(), () => pool.end());
await app.listen({ host: '0.0.0.0', port: PORT });
