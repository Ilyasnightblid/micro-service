import { fileURLToPath } from 'node:url';
import { connectBroker, declareQueue } from '@shop/common/broker';
import { consume } from '@shop/common/consumer';
import { createPool, databaseIsReachable, migrate } from '@shop/common/db';
import { createApp, onShutdown, schemas } from '@shop/common/http';
import { createCatalog, type ItemInput, type ItemPatch, type ReservationLine } from './catalog.ts';

const QUEUE = 'catalog.events';
const PORT = Number(process.env.PORT ?? 3000);
const CATEGORIES = ['TSHIRT', 'SHIRT', 'TROUSERS', 'DRESS', 'JACKET', 'SHOES', 'ACCESSORY'];
const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', 'ONE_SIZE'];

const pool = createPool(); // role catalog_svc, schema `catalog`
const catalog = createCatalog(pool);

let brokerReady = () => false;
const app = createApp('catalog-service', {
  database: () => databaseIsReachable(pool),
  broker: async () => brokerReady(),
});

// ---------- Schemas (api/openapi/catalog.yaml) ----------
const variant = {
  type: 'object',
  required: ['variantId', 'size', 'colour', 'stock'],
  additionalProperties: false,
  properties: {
    variantId: { type: 'string', pattern: '^[A-Z0-9-]{3,40}$' },
    size: { type: 'string', enum: SIZES },
    colour: { type: 'string', minLength: 2, maxLength: 30 },
    stock: { type: 'integer', minimum: 0 },
  },
} as const;

const itemInput = {
  type: 'object',
  required: ['name', 'category', 'priceCents', 'variants'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 2, maxLength: 120 },
    description: { type: 'string', maxLength: 1000 },
    category: { type: 'string', enum: CATEGORIES },
    priceCents: { type: 'integer', minimum: 0 },
    variants: { type: 'array', minItems: 1, maxItems: 50, items: variant },
  },
} as const;

const itemPatch = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    name: { type: 'string', minLength: 2, maxLength: 120 },
    priceCents: { type: 'integer', minimum: 0 },
    stock: {
      type: 'array',
      items: {
        type: 'object',
        required: ['variantId', 'stock'],
        additionalProperties: false,
        properties: { variantId: { type: 'string' }, stock: { type: 'integer', minimum: 0 } },
      },
    },
  },
} as const;

const reservationBody = {
  type: 'object',
  required: ['orderId', 'lines'],
  additionalProperties: false,
  properties: {
    orderId: schemas.uuid,
    lines: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        type: 'object',
        required: ['variantId', 'quantity'],
        additionalProperties: false,
        properties: { variantId: { type: 'string' }, quantity: { type: 'integer', minimum: 1, maximum: 10 } },
      },
    },
  },
} as const;

const itemIdParams = { type: 'object', required: ['itemId'], properties: { itemId: schemas.uuid } } as const;

// ---------- Public routes (reads need no token; writes need admin) ----------
app.get<{ Querystring: { category?: string; page: number; size: number } }>(
  '/api/v1/items',
  {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { category: { type: 'string', enum: CATEGORIES }, page: schemas.page, size: schemas.size },
      },
    },
  },
  async (req) => catalog.listItems(req.query),
);

app.post<{ Body: ItemInput }>('/api/v1/items', { config: { roles: ['admin'] }, schema: { body: itemInput } }, async (req, reply) =>
  reply.status(201).send(await catalog.createItem(req.body)),
);

app.get<{ Params: { itemId: string } }>('/api/v1/items/:itemId', { schema: { params: itemIdParams } }, async (req) =>
  catalog.getItem(req.params.itemId),
);

app.patch<{ Params: { itemId: string }; Body: ItemPatch }>(
  '/api/v1/items/:itemId',
  { config: { roles: ['admin'] }, schema: { params: itemIdParams, body: itemPatch } },
  async (req) => catalog.updateItem(req.params.itemId, req.body),
);

// ---------- Internal route (backend network only: Traefik routes /api/v1/items only) ----------
app.post<{ Body: { orderId: string; lines: ReservationLine[] } }>(
  '/internal/v1/stock/reservations',
  { schema: { body: reservationBody } },
  async (req, reply) => {
    const { created, reservation } = await catalog.reserve(req.body.orderId, req.body.lines);
    return reply.status(created ? 201 : 200).send(reservation);
  },
);

// ---------- Start ----------
await migrate(pool, 'catalog', fileURLToPath(new URL('../migrations', import.meta.url)), (msg) => app.log.info({ migration: true }, msg));

const broker = await connectBroker(app.log);
brokerReady = broker.isConnected;
const channel = await broker.connection.createConfirmChannel();
await declareQueue(channel, QUEUE, ['order.cancelled']);
await consume(channel, QUEUE, (event) => catalog.onOrderCancelled(event, app.log), app.log);

onShutdown(app, () => broker.close(), () => pool.end());
await app.listen({ host: '0.0.0.0', port: PORT });
