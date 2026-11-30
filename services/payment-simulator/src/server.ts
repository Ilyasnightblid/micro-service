// Simulated external payment provider (api/openapi/payment-simulator.yaml). Not a business service: no database,
// results kept in memory (lost on restart, acceptable for a demo provider). Failures are injected through env vars.
import { randomBytes } from 'node:crypto';
import { createApp } from '@shop/common/http';

const PORT = Number(process.env.PORT ?? 3000);
const rate = (name: string) => Math.min(1, Math.max(0, Number(process.env[name] ?? 0)));
const config = {
  failureRate: rate('FAILURE_RATE'), // share of requests answered 503
  declineRate: rate('DECLINE_RATE'), // share of charges answered 402
  latencyMs: Number(process.env.LATENCY_MS ?? 50),
  outage: process.env.OUTAGE === 'true', // every request answers 503
};

type Result = { providerRef: string; status: 'SUCCEEDED' | 'DECLINED'; httpStatus: 200 | 402 };
// Idempotency: first final result per (operation, key). A 503 is not stored, so the client can retry.
const results = new Map<string, Result>();

const app = createApp('payment-simulator');

const body = {
  type: 'object',
  required: ['orderId', 'amountCents', 'currency'],
  additionalProperties: false,
  properties: {
    orderId: { type: 'string', format: 'uuid' },
    amountCents: { type: 'integer', minimum: 1 },
    currency: { type: 'string', const: 'EUR' },
  },
} as const;
const headers = {
  type: 'object',
  required: ['idempotency-key'],
  properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 64 } },
} as const;

function route(operation: 'charges' | 'refunds') {
  app.post<{ Headers: { 'idempotency-key': string }; Body: { orderId: string; amountCents: number } }>(
    `/${operation}`,
    { schema: { headers, body } },
    async (req, reply) => {
      await new Promise((r) => setTimeout(r, config.latencyMs));
      const key = `${operation}:${req.headers['idempotency-key']}`;
      const known = results.get(key);
      if (known) return reply.status(known.httpStatus).send({ providerRef: known.providerRef, status: known.status });
      if (config.outage || Math.random() < config.failureRate) {
        req.log.info({ operation, orderId: req.body.orderId }, 'simulated provider unavailable');
        return reply.status(503).send({ error: 'UNAVAILABLE' });
      }
      const declined = operation === 'charges' && Math.random() < config.declineRate;
      const result: Result = {
        providerRef: `${operation === 'charges' ? 'ch' : 're'}_${randomBytes(4).toString('hex')}`,
        status: declined ? 'DECLINED' : 'SUCCEEDED',
        httpStatus: declined ? 402 : 200,
      };
      results.set(key, result);
      req.log.info({ operation, orderId: req.body.orderId, amountCents: req.body.amountCents, status: result.status }, 'simulated provider call');
      return reply.status(result.httpStatus).send({ providerRef: result.providerRef, status: result.status });
    },
  );
}
route('charges');
route('refunds');

app.get('/health', { logLevel: 'silent' }, async () => ({ status: 'up', ...config }));

await app.listen({ host: '0.0.0.0', port: PORT });
