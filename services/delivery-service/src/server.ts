import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

const SERVICE = 'delivery-service';
const PORT = Number(process.env.PORT ?? 3000);

const app = Fastify({
  logger: { base: { service: SERVICE, instance: hostname() } },
  // Correlation id: reuse a valid X-Correlation-Id from the caller, otherwise generate one.
  requestIdHeader: false,
  genReqId: (req) => {
    const id = req.headers['x-correlation-id'];
    return typeof id === 'string' && /^[\w.-]{1,64}$/.test(id) ? id : randomUUID();
  },
  requestIdLogLabel: 'correlationId',
});

// Echo the correlation id so a client error can be matched with the logs.
app.addHook('onSend', async (req, reply) => {
  reply.header('x-correlation-id', req.id);
});

// Liveness: the process answers. Readiness: dependencies OK (DB/broker checks added later).
app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
app.get('/health/ready', { logLevel: 'silent' }, async () => ({ status: 'ready' }));

// Placeholder for the future public contract; X-Instance proves load balancing.
app.get('/api/v1/deliveries', async (_req, reply) => {
  reply.header('x-instance', hostname());
  return { items: [] };
});

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: PORT });
