/**
 * Fastify plugin: JWT authentication via Keycloak JWKS.
 * Validates RS256 access tokens, extracts userId (sub) and realm role.
 * Skips health, metrics, and internal endpoints.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

export type Role = 'customer' | 'staff' | 'courier' | 'admin';

export interface AuthUser {
  userId: string;
  role: Role;
  roles: Role[];
}

export interface AuthPluginOptions {
  /** JWKS endpoint, e.g. https://auth.shop.localhost/realms/shop/protocol/openid-connect/certs */
  jwksUri: string;
  /** Expected issuer, e.g. https://auth.shop.localhost/realms/shop */
  issuer: string;
  /** Expected audience (azp or aud claim). */
  audience?: string;
}

// Paths that skip authentication entirely.
const SKIP_PREFIXES = ['/health', '/metrics', '/internal/'];

const VALID_ROLES: ReadonlySet<string> = new Set<Role>(['customer', 'staff', 'courier', 'admin']);

interface KeycloakJWTPayload extends JWTPayload {
  realm_access?: { roles?: string[] };
  preferred_username?: string;
}

/**
 * Register JWT authentication on a Fastify instance.
 * After registration, every request (except skipped paths) has `req.authUser`.
 */
export async function registerAuth(app: FastifyInstance, opts: AuthPluginOptions): Promise<void> {
  const jwks = createRemoteJWKSet(new URL(opts.jwksUri));

  // Decorate requests with authUser.
  app.decorateRequest('authUser', null);

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    // Skip non-authenticated paths.
    if (SKIP_PREFIXES.some((p) => req.url.startsWith(p))) return;

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid Authorization header', correlationId: req.id } });
      return;
    }

    const token = authHeader.slice(7);

    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: opts.issuer,
        ...(opts.audience ? { audience: opts.audience } : {}),
      }) as { payload: KeycloakJWTPayload };

      const realmRoles = (payload.realm_access?.roles ?? []).filter((r) => VALID_ROLES.has(r)) as Role[];

      // Pick the highest-privilege role: admin > staff > courier > customer.
      const role: Role = realmRoles.includes('admin') ? 'admin'
        : realmRoles.includes('staff') ? 'staff'
        : realmRoles.includes('courier') ? 'courier'
        : realmRoles.includes('customer') ? 'customer'
        : 'customer';

      (req as FastifyRequest & { authUser: AuthUser }).authUser = {
        userId: payload.sub ?? 'anonymous',
        role,
        roles: realmRoles,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Token validation failed';
      reply.code(401).send({ error: { code: 'UNAUTHORIZED', message, correlationId: req.id } });
    }
  });
}
