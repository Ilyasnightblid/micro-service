import type { FastifyRequest } from 'fastify';
import { AppError } from './errors.ts';
import type { Role } from './stateMachine.ts';

export type Caller = { sub: string; role: Role };

const ROLES: readonly Role[] = ['customer', 'staff', 'courier', 'admin'];

// TEMPORARY (iteration 2): identity taken from the X-Dev-User / X-Dev-Role headers so the API can be exercised
// before Keycloak exists. Enabled only when DEV_AUTH=true. Iteration 4 replaces this function with JWT
// validation (JWKS, iss, aud, exp) and reads `sub` and `realm_access.roles` from the token; callers keep the
// same Caller shape. Never enable DEV_AUTH outside a private test deployment.
const DEV_AUTH = process.env.DEV_AUTH === 'true';

export function authenticate(req: FastifyRequest): Caller {
  if (!DEV_AUTH) throw new AppError(401, 'UNAUTHORIZED', 'Authentication is not configured yet');
  const sub = req.headers['x-dev-user'];
  const role = req.headers['x-dev-role'];
  if (typeof sub !== 'string' || !/^[\w.@-]{1,64}$/.test(sub) || typeof role !== 'string' || !ROLES.includes(role as Role)) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid credentials');
  }
  return { sub, role: role as Role };
}

/** 401 if not authenticated, 403 if the role is not one of `allowed`. */
export function requireRole(req: FastifyRequest, allowed: readonly Role[]): Caller {
  const caller = authenticate(req);
  if (!allowed.includes(caller.role)) throw new AppError(403, 'FORBIDDEN', 'Role not allowed');
  return caller;
}
