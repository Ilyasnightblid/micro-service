/**
 * Tests of the JWT plugin against a local JWKS server and locally signed tokens
 * (same checks as with Keycloak: signature, issuer, audience, expiry, roles).
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { registerAuth, requireRole, getAuthUser, pickRole, allowRoles, callerOf } from '../src/auth.js';

const ISSUER = 'https://auth.shop.test/realms/shop';
const AUDIENCE = 'shop-api';

let signingKey: CryptoKey;
let jwksServer: Server;
let app: FastifyInstance;

async function token(claims: Record<string, unknown>, opts: { key?: CryptoKey; issuer?: string; audience?: string; exp?: string } = {}) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(opts.key ?? signingKey);
}

const customer = { sub: 'user-1', realm_access: { roles: ['customer', 'default-roles-shop'] } };

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  jwksServer = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
  const { port } = jwksServer.address() as AddressInfo;

  app = Fastify();
  await registerAuth(app, {
    jwksUri: `http://127.0.0.1:${port}/certs`,
    issuer: ISSUER,
    audience: AUDIENCE,
    publicRoutes: ['GET /public'],
  });
  app.get('/health/live', async () => ({ status: 'up' }));
  app.get('/public', async (req) => ({ user: getAuthUser(req) }));
  app.get('/me', async (req) => getAuthUser(req));
  app.post('/staff-only', async (req, reply) => {
    const user = requireRole(req, reply, ['staff']);
    if (!user) return;
    return { ok: true };
  });
  app.post('/admin/:id', {
    preValidation: allowRoles(['admin']),
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    },
  }, async (req) => ({ caller: callerOf(req).userId }));
  await app.ready();
});

after(async () => {
  await app.close();
  jwksServer.close();
});

test('pickRole keeps known roles and picks the most privileged', () => {
  assert.deepEqual(pickRole(['customer', 'staff', 'offline_access']), { role: 'staff', roles: ['staff', 'customer'] });
  assert.deepEqual(pickRole(['offline_access']), { role: undefined, roles: [] });
});

test('health paths need no token', async () => {
  const res = await app.inject({ url: '/health/live' });
  assert.equal(res.statusCode, 200);
});

test('missing token gives 401 with the contract error body', async () => {
  const res = await app.inject({ url: '/me', headers: { 'x-correlation-id': 'c-1' } });
  assert.equal(res.statusCode, 401);
  assert.equal(res.json().error.code, 'UNAUTHORIZED');
});

test('valid token exposes the caller', async () => {
  const res = await app.inject({ url: '/me', headers: { authorization: `Bearer ${await token(customer)}` } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { userId: 'user-1', role: 'customer', roles: ['customer'] });
});

test('staff account (staff + default customer role) acts as staff', async () => {
  const jwt = await token({ sub: 'staff-1', realm_access: { roles: ['customer', 'staff'] } });
  const res = await app.inject({ method: 'POST', url: '/staff-only', headers: { authorization: `Bearer ${jwt}` } });
  assert.equal(res.statusCode, 200);
});

test('wrong role gives 403', async () => {
  const res = await app.inject({ method: 'POST', url: '/staff-only', headers: { authorization: `Bearer ${await token(customer)}` } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().error.code, 'FORBIDDEN');
});

test('wrong issuer, wrong audience, expired or tampered tokens give 401', async () => {
  const other = (await generateKeyPair('RS256')).privateKey;
  const bad = [
    await token(customer, { issuer: 'https://evil.test/realms/shop' }),
    await token(customer, { audience: 'account' }),
    await token(customer, { exp: '-1m' }),
    await token(customer, { key: other }),
  ];
  for (const jwt of bad) {
    const res = await app.inject({ url: '/me', headers: { authorization: `Bearer ${jwt}` } });
    assert.equal(res.statusCode, 401);
  }
});

test('token without a shop role gives 403', async () => {
  const jwt = await token({ sub: 'svc', realm_access: { roles: ['offline_access'] } });
  const res = await app.inject({ url: '/me', headers: { authorization: `Bearer ${jwt}` } });
  assert.equal(res.statusCode, 403);
});

test('public route works without a token but still rejects a bad one', async () => {
  const anonymous = await app.inject({ url: '/public' });
  assert.equal(anonymous.statusCode, 200);
  assert.deepEqual(anonymous.json(), { user: null });
  const bad = await app.inject({ url: '/public', headers: { authorization: 'Bearer not-a-jwt' } });
  assert.equal(bad.statusCode, 401);
});

test('allowRoles checks the role before validation: wrong role with an invalid request gets 403, not 400', async () => {
  const customerJwt = await token(customer);
  const bad = await app.inject({ method: 'POST', url: '/admin/not-a-uuid', payload: {}, headers: { authorization: `Bearer ${customerJwt}` } });
  assert.equal(bad.statusCode, 403);
  assert.equal(bad.json().error.code, 'FORBIDDEN');
  const anonymous = await app.inject({ method: 'POST', url: '/admin/not-a-uuid', payload: {} });
  assert.equal(anonymous.statusCode, 401);
});

test('allowRoles lets the right role through to validation and the handler', async () => {
  const adminJwt = await token({ sub: 'admin-1', realm_access: { roles: ['admin'] } });
  const invalid = await app.inject({ method: 'POST', url: '/admin/not-a-uuid', payload: {}, headers: { authorization: `Bearer ${adminJwt}` } });
  assert.equal(invalid.statusCode, 400);
  const ok = await app.inject({
    method: 'POST', url: '/admin/6f1c2a8e-3b7d-4c55-9a51-0d2b1e7f9c10', payload: { name: 'x' }, headers: { authorization: `Bearer ${adminJwt}` },
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { caller: 'admin-1' });
});
