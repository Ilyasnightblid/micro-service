import Fastify, { type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { requireRole, type Caller } from './auth.ts';
import { databaseIsReachable, migrate, pool } from './db.ts';
import { AppError, errorBody, toFieldName } from './errors.ts';
import { createOrder, getOrder, listOrders, transition, type CreateOrderInput, type HttpAction } from './orders.ts';
import { ORDER_STATES, type OrderState, type Role } from './stateMachine.ts';

const SERVICE = 'order-service';
const PORT = Number(process.env.PORT ?? 3000);

declare module 'fastify' {
  interface FastifyRequest {
    caller: Caller;
  }
  interface FastifyContextConfig {
    roles?: readonly Role[];
  }
}

const app = Fastify({
  logger: { base: { service: SERVICE, instance: hostname() } },
  // Correlation id: reuse a valid X-Correlation-Id from the caller, otherwise generate one.
  requestIdHeader: false,
  genReqId: (req) => {
    const id = req.headers['x-correlation-id'];
    return typeof id === 'string' && /^[\w.-]{1,64}$/.test(id) ? id : randomUUID();
  },
  requestIdLogLabel: 'correlationId',
  // Reject unknown properties (contract: additionalProperties false) instead of silently removing them.
  ajv: { customOptions: { removeAdditional: false, allErrors: true } },
});

app.decorateRequest('caller', null as unknown as Caller);

// Echo the correlation id so a client error can be matched with the logs; X-Instance proves load balancing.
const INSTANCE = hostname();
app.addHook('onSend', async (req, reply) => {
  reply.header('x-correlation-id', req.id);
  reply.header('x-instance', INSTANCE);
});

// Authentication and role check before body validation: 401/403 take precedence over 400.
app.addHook('preValidation', async (req: FastifyRequest) => {
  const roles = req.routeOptions.config.roles;
  if (roles) req.caller = requireRole(req, roles);
});

app.setErrorHandler((err, req, reply) => {
  if (err instanceof AppError) {
    return reply.status(err.statusCode).send(errorBody(err.code, err.message, req.id, err.fields));
  }
  const fe = err as { validation?: Array<{ instancePath: string; message?: string; params: Record<string, unknown> }>; validationContext?: string; statusCode?: number; message: string };
  if (fe.validation) {
    const fields = fe.validation.map((v) => ({
      field: toFieldName(v.instancePath, v.params.missingProperty as string | undefined) || fe.validationContext || 'request',
      message: v.message ?? 'is invalid',
    }));
    return reply.status(400).send(errorBody('VALIDATION_ERROR', 'Invalid request', req.id, fields));
  }
  if (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500) {
    // Malformed JSON, wrong content type, body too large...
    return reply.status(fe.statusCode).send(errorBody('VALIDATION_ERROR', fe.message, req.id));
  }
  req.log.error({ err }, 'unhandled error');
  return reply.status(500).send(errorBody('INTERNAL_ERROR', 'Internal error', req.id));
});

app.setNotFoundHandler((req, reply) => {
  reply.status(404).send(errorBody('NOT_FOUND', 'Route not found', req.id));
});

// ---------- Health ----------
app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
app.get('/health/ready', { logLevel: 'silent' }, async (_req, reply) => {
  if (await databaseIsReachable()) return { status: 'ready' };
  return reply.status(503).send({ status: 'not ready', database: 'unreachable' });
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

const uuid = { type: 'string', format: 'uuid' } as const;
const orderIdParams = { type: 'object', required: ['orderId'], properties: { orderId: uuid } } as const;

// ---------- Routes ----------
type OrderIdParams = { Params: { orderId: string } };

app.post<{ Body: CreateOrderInput; Headers: { 'idempotency-key': string } }>(
  '/api/v1/orders',
  {
    config: { roles: ['customer'] },
    schema: {
      headers: { type: 'object', required: ['idempotency-key'], properties: { 'idempotency-key': uuid } },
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
        properties: {
          status: { type: 'string', enum: [...ORDER_STATES] },
          page: { type: 'integer', minimum: 0, default: 0 },
          size: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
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
  type: ['object', 'null'],
  additionalProperties: false,
  properties: { reason: { type: 'string', maxLength: 200 } },
});

// ---------- Start / stop ----------
const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await migrate((msg) => app.log.info({ migration: true }, msg));
await app.listen({ host: '0.0.0.0', port: PORT });
