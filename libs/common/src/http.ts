/**
 * HTTP conventions shared by every service (api/openapi/order.yaml, common rules):
 * JSON logs with service, instance and correlationId; X-Correlation-Id reused when valid, otherwise generated,
 * and echoed on every response; error body { error: { code, message, correlationId, fields? } };
 * GET /health/live (process) and GET /health/ready (dependencies), not routed by Traefik.
 */

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { IncomingMessage } from 'node:http';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { registerMetrics } from './metrics.js';

const CORRELATION_ID = /^[\w.-]{1,64}$/;

/**
 * Fastify constructor options: JSON logger and correlation id as request id (logged as `correlationId`).
 * `LogController` is the class exported by the service's own fastify package (Fastify checks the instance).
 */
export function serviceOptions<T>(service: string, LogController: new (options: { requestIdLogLabel: string }) => T) {
  return {
    logger: { base: { service, instance: hostname() } },
    logController: new LogController({ requestIdLogLabel: 'correlationId' }),
    requestIdHeader: false as const,
    genReqId: (req: IncomingMessage) => {
      const id = req.headers['x-correlation-id'];
      return typeof id === 'string' && CORRELATION_ID.test(id) ? id : randomUUID();
    },
  };
}

/** Error body of the contracts. */
export function errorBody(code: string, message: string, correlationId: string, fields?: { field: string; message: string }[]) {
  return { error: { code, message, correlationId, ...(fields ? { fields } : {}) } };
}

/**
 * Error handler: schema validation errors become 400 VALIDATION_ERROR with the invalid fields
 * (e.g. "lines.0.quantity"); unexpected errors become 500 INTERNAL_ERROR without internal details.
 */
export function errorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (err.validation) {
    return reply.code(400).send(errorBody(
      'VALIDATION_ERROR',
      'Invalid request',
      req.id,
      err.validation.map((v) => ({
        field: v.instancePath
          ? v.instancePath.slice(1).replace(/\//g, '.')
          : String((v.params as { missingProperty?: string }).missingProperty ?? err.validationContext ?? 'request'),
        message: v.message ?? 'Invalid',
      })),
    ));
  }
  const statusCode = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
  if (statusCode >= 500) req.log.error({ err }, 'Request failed');
  return reply.code(statusCode).send(errorBody(
    statusCode >= 500 ? 'INTERNAL_ERROR' : (err.code ?? 'BAD_REQUEST'),
    statusCode >= 500 ? 'Internal server error' : err.message,
    req.id,
  ));
}

/**
 * Register the common HTTP behaviour: correlation id echo, error format, 404 format, /metrics,
 * and the two health probes. `ready` resolves to true when the service's dependencies are reachable.
 */
export function registerHttpBasics(app: FastifyInstance, service: string, ready: () => Promise<boolean>): void {
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-correlation-id', req.id);
  });
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errorBody('NOT_FOUND', 'Route not found', req.id));
  });
  registerMetrics(app, service);

  // Liveness: the event loop answers (a frozen process fails it, and autoheal restarts the container).
  app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
  // Readiness: Traefik and Docker take the replica out of service while it answers 503.
  app.get('/health/ready', { logLevel: 'silent' }, async (_req, reply) => {
    const ok = await ready().catch(() => false);
    if (!ok) reply.code(503);
    return { status: ok ? 'ready' : 'not_ready' };
  });
}
