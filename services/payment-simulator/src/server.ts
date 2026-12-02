/**
 * Payment provider simulator.
 * Accepts charge and refund requests with configurable failure injection.
 * Idempotent by Idempotency-Key header: a repeated key returns the first result.
 */

import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

const SERVICE = 'payment-simulator';
const PORT = Number(process.env.PORT ?? 3000);

const FAILURE_RATE = Number(process.env.FAILURE_RATE ?? 0);
const DECLINE_RATE = Number(process.env.DECLINE_RATE ?? 0);
const LATENCY_MS = Number(process.env.LATENCY_MS ?? 50);
const OUTAGE = process.env.OUTAGE === 'true';

const app = Fastify({
  logger: { base: { service: SERVICE, instance: hostname() } },
  requestIdHeader: false,
  genReqId: () => randomUUID(),
  requestIdLogLabel: 'correlationId',
});

// In-memory idempotency store (sufficient for a simulator).
const idempotencyStore = new Map<string, { status: number; body: unknown }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Simulate latency and decide the outcome based on env-configured rates. */
async function simulateOutcome(
  key: string,
  kind: 'charge' | 'refund',
): Promise<{ status: number; body: unknown }> {
  if (LATENCY_MS > 0) await sleep(LATENCY_MS);

  if (OUTAGE || Math.random() < FAILURE_RATE) {
    return { status: 503, body: { error: 'UNAVAILABLE' } };
  }

  if (kind === 'charge' && Math.random() < DECLINE_RATE) {
    const result = {
      status: 402,
      body: { providerRef: `ch_${randomUUID().slice(0, 6)}`, status: 'DECLINED' },
    };
    idempotencyStore.set(key, result);
    return result;
  }

  const prefix = kind === 'charge' ? 'ch' : 'rf';
  const result = {
    status: 200,
    body: { providerRef: `${prefix}_${randomUUID().slice(0, 6)}`, status: 'SUCCEEDED' },
  };
  idempotencyStore.set(key, result);
  return result;
}

app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
app.get('/health', { logLevel: 'silent' }, async () => ({ status: 'up' }));

app.post<{ Body: { orderId: string; amountCents: number; currency: string } }>(
  '/charges',
  async (req, reply) => {
    const key = req.headers['idempotency-key'] as string | undefined;
    if (!key) {
      reply.code(400);
      return { error: 'Idempotency-Key header required' };
    }

    const cached = idempotencyStore.get(key);
    if (cached) {
      reply.code(cached.status);
      return cached.body;
    }

    const result = await simulateOutcome(key, 'charge');
    reply.code(result.status);
    return result.body;
  },
);

app.post<{ Body: { orderId: string; amountCents: number; currency: string } }>(
  '/refunds',
  async (req, reply) => {
    const key = req.headers['idempotency-key'] as string | undefined;
    if (!key) {
      reply.code(400);
      return { error: 'Idempotency-Key header required' };
    }

    const cached = idempotencyStore.get(key);
    if (cached) {
      reply.code(cached.status);
      return cached.body;
    }

    const result = await simulateOutcome(key, 'refund');
    reply.code(result.status);
    return result.body;
  },
);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: PORT });
