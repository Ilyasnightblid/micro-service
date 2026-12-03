/**
 * Simulated external payment provider (api/openapi/payment-simulator.yaml). Not a business service.
 * POST /charges and POST /refunds, idempotent by Idempotency-Key (the payment-service sends the orderId):
 * a repeated key on the same endpoint returns the first result without charging or refunding again.
 * Failures are injected with environment variables (restart the container to change them):
 *   FAILURE_RATE (share of 503), DECLINE_RATE (share of 402 on charges), LATENCY_MS, OUTAGE=true (always 503).
 */

import Fastify, { LogController } from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

const SERVICE = 'payment-simulator';
const PORT = Number(process.env.PORT ?? 3000);
const FAILURE_RATE = Number(process.env.FAILURE_RATE ?? 0);
const DECLINE_RATE = Number(process.env.DECLINE_RATE ?? 0);
const LATENCY_MS = Number(process.env.LATENCY_MS ?? 50);
const OUTAGE = process.env.OUTAGE === 'true';

type Kind = 'charge' | 'refund';
type Outcome = { status: 200 | 402 | 503; body: unknown };

/** First final result per endpoint and Idempotency-Key (503 is not stored: the caller may retry). */
const results: Record<Kind, Map<string, Outcome>> = { charge: new Map(), refund: new Map() };

const app = Fastify({
  logger: { base: { service: SERVICE, instance: hostname() } },
  logController: new LogController({ requestIdLogLabel: 'correlationId' }),
  requestIdHeader: false,
  genReqId: () => randomUUID(),
});

const bodySchema = {
  type: 'object',
  required: ['orderId', 'amountCents', 'currency'],
  additionalProperties: false,
  properties: {
    orderId: { type: 'string', format: 'uuid' },
    amountCents: { type: 'integer', minimum: 1 },
    currency: { type: 'string', const: 'EUR' },
  },
} as const;

const headersSchema = {
  type: 'object',
  required: ['idempotency-key'],
  properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 100 } },
} as const;

async function simulate(kind: Kind, key: string): Promise<Outcome> {
  const previous = results[kind].get(key);
  if (previous) return previous;
  if (LATENCY_MS > 0) await new Promise((r) => setTimeout(r, LATENCY_MS));
  if (OUTAGE || Math.random() < FAILURE_RATE) return { status: 503, body: { status: 'UNAVAILABLE' } };
  // A concurrent call with the same key may have finished during the latency.
  const concurrent = results[kind].get(key);
  if (concurrent) return concurrent;

  const declined = kind === 'charge' && Math.random() < DECLINE_RATE;
  const outcome: Outcome = {
    status: declined ? 402 : 200,
    body: { providerRef: `${kind === 'charge' ? 'ch' : 'rf'}_${randomUUID().slice(0, 8)}`, status: declined ? 'DECLINED' : 'SUCCEEDED' },
  };
  results[kind].set(key, outcome);
  return outcome;
}

for (const kind of ['charge', 'refund'] as const) {
  app.post<{ Headers: { 'idempotency-key': string } }>(
    kind === 'charge' ? '/charges' : '/refunds',
    { schema: { headers: headersSchema, body: bodySchema } },
    async (req, reply) => {
      const outcome = await simulate(kind, req.headers['idempotency-key']);
      req.log.info({ kind, key: req.headers['idempotency-key'], status: outcome.status }, 'Provider call');
      reply.code(outcome.status);
      return outcome.body;
    },
  );
}

app.get('/health', { logLevel: 'silent' }, async () => ({ status: 'up' }));
app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
app.get('/health/ready', { logLevel: 'silent' }, async () => ({ status: 'ready' }));

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: PORT });
