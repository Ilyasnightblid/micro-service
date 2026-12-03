/**
 * JWT authentication and role checks shared by every service (ADR-06).
 *
 * registerAuth() adds an onRequest hook that validates the Keycloak access token:
 * RS256 signature against the cached JWKS (fetched over the internal network), issuer, audience and expiry.
 * The caller's role comes from the `realm_access.roles` claim; its id is the token `sub`.
 * Health, metrics and internal paths are never authenticated (they are not routed by Traefik).
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

export type Role = 'customer' | 'staff' | 'courier' | 'admin';

export interface AuthUser {
  /** Keycloak user id (token `sub`). */
  userId: string;
  /** Highest-privilege realm role of the caller. */
  role: Role;
  /** Every recognised realm role in the token. */
  roles: Role[];
}

export interface AuthPluginOptions {
  /** JWKS endpoint on the internal network, e.g. http://keycloak:8080/realms/shop/protocol/openid-connect/certs */
  jwksUri: string;
  /** Expected issuer (public hostname), e.g. https://auth.shop.localhost/realms/shop */
  issuer: string;
  /** Expected audience (the Keycloak audience mapper adds `shop-api`). Not checked when empty. */
  audience?: string;
  /**
   * Routes readable without a token, as "METHOD /route/pattern" (e.g. "GET /api/v1/items/:itemId").
   * A token sent to a public route is still validated.
   */
  publicRoutes?: string[];
}

/** Paths never authenticated: probes, Prometheus scraping and backend-only calls. */
const SKIP_PREFIXES = ['/health/', '/metrics', '/internal/'];

/** Roles from the most to the least privileged. */
const ROLE_PRIORITY: readonly Role[] = ['admin', 'staff', 'courier', 'customer'];

interface KeycloakJWTPayload extends JWTPayload {
  realm_access?: { roles?: string[] };
}

/** Error body of the contracts: { error: { code, message, correlationId } }. */
function sendError(reply: FastifyReply, status: number, code: string, message: string, correlationId: string) {
  return reply.code(status).send({ error: { code, message, correlationId } });
}

/**
 * Keep the recognised realm roles and pick the highest-privilege one (undefined when none).
 * Keycloak adds `customer` to every account through the realm default role, so a staff token
 * carries both `staff` and `customer`: the most privileged role wins.
 */
export function pickRole(realmRoles: readonly string[]): { role: Role | undefined; roles: Role[] } {
  const roles = ROLE_PRIORITY.filter((r) => realmRoles.includes(r));
  return { role: roles[0], roles };
}

/**
 * Register JWT authentication on a Fastify instance (before the routes).
 * After it, the caller of every authenticated request is read with getAuthUser().
 */
export async function registerAuth(app: FastifyInstance, opts: AuthPluginOptions): Promise<void> {
  // jose caches the keys and refetches them when a token uses an unknown key id.
  const jwks = createRemoteJWKSet(new URL(opts.jwksUri));
  const publicRoutes = new Set(opts.publicRoutes ?? []);

  app.decorateRequest('authUser', null);

  // An async hook that sends a reply must return it, so that Fastify stops the request there.
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (SKIP_PREFIXES.some((p) => req.url.startsWith(p))) return;

    const authHeader = req.headers.authorization;
    if (!authHeader) {
      if (publicRoutes.has(`${req.method} ${req.routeOptions.url}`)) return;
      return sendError(reply, 401, 'UNAUTHORIZED', 'Missing Authorization header', req.id);
    }
    if (!authHeader.startsWith('Bearer ')) {
      return sendError(reply, 401, 'UNAUTHORIZED', 'Authorization header must be "Bearer <token>"', req.id);
    }

    let payload: KeycloakJWTPayload;
    try {
      ({ payload } = await jwtVerify<KeycloakJWTPayload>(authHeader.slice(7), jwks, {
        issuer: opts.issuer,
        algorithms: ['RS256'],
        ...(opts.audience ? { audience: opts.audience } : {}),
      }));
    } catch (err) {
      req.log.info({ reason: err instanceof Error ? err.message : String(err) }, 'Token rejected');
      return sendError(reply, 401, 'UNAUTHORIZED', 'Invalid or expired token', req.id);
    }

    const { role, roles } = pickRole(payload.realm_access?.roles ?? []);
    if (!payload.sub || !role) {
      return sendError(reply, 403, 'FORBIDDEN', 'Token has no user id or no shop role', req.id);
    }
    (req as FastifyRequest & { authUser: AuthUser }).authUser = { userId: payload.sub, role, roles };
  });
}

/** Caller of an authenticated request, or null on a public route called without a token. */
export function getAuthUser(req: FastifyRequest): AuthUser | null {
  return (req as FastifyRequest & { authUser: AuthUser | null }).authUser;
}

/**
 * Role check for a route handler. Returns the caller when their role is allowed; otherwise sends
 * 401 (no caller) or 403 (role not allowed) and returns null, and the handler just returns.
 */
export function requireRole(req: FastifyRequest, reply: FastifyReply, allowed: readonly Role[]): AuthUser | null {
  const user = getAuthUser(req);
  if (!user) {
    sendError(reply, 401, 'UNAUTHORIZED', 'Authentication required', req.id);
    return null;
  }
  if (!allowed.includes(user.role)) {
    req.log.info({ userId: user.userId, role: user.role, allowed }, 'Access denied (role)');
    sendError(reply, 403, 'FORBIDDEN', `Role ${user.role} is not allowed here`, req.id);
    return null;
  }
  return user;
}

/**
 * Route option `preValidation: allowRoles([...])`: the role check runs before the body, query and params are
 * validated, so a caller without the role gets 403 whatever the request contains (never a 400 that would
 * reveal the expected schema). The handler then reads its caller with callerOf().
 */
export function allowRoles(allowed: readonly Role[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!requireRole(req, reply, allowed)) return reply;
  };
}

/** Caller of a route protected by allowRoles() (always present there). */
export function callerOf(req: FastifyRequest): AuthUser {
  const user = getAuthUser(req);
  if (!user) throw new Error('callerOf() used on a route without allowRoles()');
  return user;
}
