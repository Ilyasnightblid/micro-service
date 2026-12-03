/**
 * Tests of the shared HTTP conventions: correlation id, error format, health probes, metrics,
 * and of the event helpers (routing keys, envelope).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { LogController } from 'fastify';
import { serviceOptions, registerHttpBasics } from '../src/http.js';
import { routingKeyOf, buildEvent } from '../src/messaging.js';

async function build(ready: () => Promise<boolean>) {
  const app = Fastify({ ...serviceOptions('test-service', LogController), logger: false });
  registerHttpBasics(app, 'test-service', ready);
  app.post('/items', {
    schema: {
      body: {
        type: 'object',
        required: ['lines'],
        properties: { lines: { type: 'array', items: { type: 'object', properties: { quantity: { type: 'integer', maximum: 10 } } } } },
      },
    },
  }, async () => ({ ok: true }));
  app.get('/boom', async () => { throw new Error('secret detail'); });
  await app.ready();
  return app;
}

test('a valid X-Correlation-Id is reused and echoed', async () => {
  const app = await build(async () => true);
  const res = await app.inject({ url: '/health/live', headers: { 'x-correlation-id': 'demo-1' } });
  assert.equal(res.headers['x-correlation-id'], 'demo-1');
});

test('an invalid X-Correlation-Id is replaced by a generated one', async () => {
  const app = await build(async () => true);
  const res = await app.inject({ url: '/health/live', headers: { 'x-correlation-id': 'bad id with spaces' } });
  assert.match(String(res.headers['x-correlation-id']), /^[0-9a-f-]{36}$/);
});

test('validation errors give 400 VALIDATION_ERROR with field paths', async () => {
  const app = await build(async () => true);
  const res = await app.inject({ method: 'POST', url: '/items', payload: { lines: [{ quantity: 11 }] } });
  assert.equal(res.statusCode, 400);
  const { error } = res.json();
  assert.equal(error.code, 'VALIDATION_ERROR');
  assert.equal(error.fields[0].field, 'lines.0.quantity');
  assert.equal(error.correlationId, res.headers['x-correlation-id']);
});

test('unexpected errors give 500 without internal details', async () => {
  const app = await build(async () => true);
  const res = await app.inject({ url: '/boom' });
  assert.equal(res.statusCode, 500);
  assert.equal(res.json().error.code, 'INTERNAL_ERROR');
  assert.doesNotMatch(res.body, /secret detail/);
});

test('unknown routes give 404 in the contract format', async () => {
  const app = await build(async () => true);
  const res = await app.inject({ url: '/nope' });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error.code, 'NOT_FOUND');
});

test('readiness follows the dependency check', async () => {
  let up = true;
  const app = await build(async () => up);
  assert.equal((await app.inject({ url: '/health/ready' })).statusCode, 200);
  up = false;
  assert.equal((await app.inject({ url: '/health/ready' })).statusCode, 503);
});

test('/metrics exposes the HTTP latency histogram', async () => {
  const app = await build(async () => true);
  await app.inject({ method: 'POST', url: '/items', payload: { lines: [] } });
  const res = await app.inject({ url: '/metrics' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /http_request_duration_seconds_count\{[^}]*route="\/items"[^}]*\} 1/);
});

test('routing key and envelope follow the AsyncAPI contract', () => {
  assert.equal(routingKeyOf('OrderCreated'), 'order.created');
  assert.equal(routingKeyOf('CourierAssigned'), 'courier.assigned');
  assert.equal(routingKeyOf('PaymentRefunded'), 'payment.refunded');
  const e = buildEvent('OrderReady', 'o-1', 'c-1', { pickupZone: 'A' });
  assert.equal(e.version, 1);
  assert.equal(e.orderId, 'o-1');
  assert.equal(e.correlationId, 'c-1');
  assert.ok(!Number.isNaN(Date.parse(e.occurredAt)));
});
