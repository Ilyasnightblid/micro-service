import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { requireRole, type Caller, type Role } from './auth.ts';
import { AppError, errorBody, toFieldName } from './errors.ts';

// Services import Fastify types from here, so that there is a single copy of Fastify (owned by this library).
export type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set when the route declares `config.roles`. */
    caller: Caller;
  }
  interface FastifyContextConfig {
    /** Roles allowed on the route: 401 without identity, 403 with another role (checked before body validation). */
    roles?: readonly Role[];
  }
}

export const INSTANCE = hostname();

/**
 * Fastify app with the conventions shared by every service (root CLAUDE.md, "HTTP conventions"):
 * JSON logs with `correlationId`, X-Correlation-Id reused or generated and echoed, X-Instance, contract error body,
 * role check from `config.roles`, GET /health/live and GET /health/ready (503 when one check fails).
 */
export function createApp(service: string, readinessChecks: Record<string, () => Promise<boolean>> = {}): FastifyInstance {
  const app = Fastify({
    logger: { base: { service, instance: INSTANCE } },
    requestIdHeader: false,
    genReqId: (req) => {
      const id = req.headers['x-correlation-id'];
      return typeof id === 'string' && /^[\w.-]{1,64}$/.test(id) ? id : randomUUID();
    },
    requestIdLogLabel: 'correlationId',
    // Reject unknown properties (contracts: additionalProperties false) instead of silently removing them.
    ajv: { customOptions: { removeAdditional: false, allErrors: true } },
  });

  app.decorateRequest('caller', null as unknown as Caller);

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-correlation-id', req.id);
    reply.header('x-instance', INSTANCE);
  });

  app.addHook('preValidation', async (req) => {
    const roles = req.routeOptions.config.roles;
    if (roles) req.caller = requireRole(req, roles);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send(errorBody(err.code, err.message, req.id, err.fields));
    }
    const fe = err as {
      validation?: Array<{ instancePath: string; message?: string; params: Record<string, unknown> }>;
      validationContext?: string;
      statusCode?: number;
      message: string;
    };
    if (fe.validation) {
      const fields = fe.validation.map((v) => ({
        field:
          toFieldName(v.instancePath, (v.params.missingProperty ?? v.params.additionalProperty) as string | undefined) ||
          fe.validationContext ||
          'request',
        message: v.message ?? 'is invalid',
      }));
      return reply.status(400).send(errorBody('VALIDATION_ERROR', 'Invalid request', req.id, fields));
    }
    if (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500) {
      return reply.status(fe.statusCode).send(errorBody('VALIDATION_ERROR', fe.message, req.id)); // bad JSON, media type...
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send(errorBody('INTERNAL_ERROR', 'Internal error', req.id));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send(errorBody('NOT_FOUND', 'Route not found', req.id));
  });

  app.get('/health/live', { logLevel: 'silent' }, async () => ({ status: 'up' }));
  app.get('/health/ready', { logLevel: 'silent' }, async (_req, reply) => {
    const names = Object.keys(readinessChecks);
    const results = await Promise.all(names.map((n) => readinessChecks[n]!().catch(() => false)));
    const failed = names.filter((_, i) => !results[i]);
    if (failed.length === 0) return { status: 'ready' };
    return reply.status(503).send({ status: 'not ready', failed });
  });

  return app;
}

/** Shared JSON schemas. */
export const schemas = {
  uuid: { type: 'string', format: 'uuid' },
  page: { type: 'integer', minimum: 0, default: 0 },
  size: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
} as const;

/** Stop HTTP, then the other resources, on SIGTERM/SIGINT (docker stop). */
export function onShutdown(app: FastifyInstance, ...closers: Array<() => Promise<unknown>>): void {
  const shutdown = async () => {
    await app.close().catch(() => {});
    for (const close of closers) await close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
