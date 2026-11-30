import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptNumber } from './consumer.ts';
import { toFieldName } from './errors.ts';
import { parseEnvelope, routingKey } from './events.ts';

test('routing key is the event type in dot case', () => {
  assert.equal(routingKey('OrderCreated'), 'order.created');
  assert.equal(routingKey('CourierAssigned'), 'courier.assigned');
  assert.equal(routingKey('PaymentRefunded'), 'payment.refunded');
});

test('attempt number counts the rejections from this queue only', () => {
  assert.equal(attemptNumber(undefined, 'order.events'), 1);
  assert.equal(attemptNumber({}, 'order.events'), 1);
  const headers = {
    'x-death': [
      { queue: 'order.events', reason: 'rejected', count: 2 },
      { queue: 'order.events.retry', reason: 'expired', count: 2 },
      { queue: 'payment.events', reason: 'rejected', count: 5 },
    ],
  };
  assert.equal(attemptNumber(headers, 'order.events'), 3);
  assert.equal(attemptNumber({ 'x-death': [{ queue: 'q', reason: 'rejected', count: { '!': 'long', value: 1 } }] }, 'q'), 2);
});

test('field names follow the contract notation', () => {
  assert.equal(toFieldName('/lines/0/quantity'), 'lines[0].quantity');
  assert.equal(toFieldName('/deliveryAddress', 'city'), 'deliveryAddress.city');
  assert.equal(toFieldName('', 'lines'), 'lines');
});

test('envelope parsing rejects malformed messages', () => {
  const ok = { eventId: '3e9a7c10-1f2b-4d5e-8a6b-7c8d9e0f1a2b', type: 'OrderCreated', version: 1, occurredAt: 'x', correlationId: 'c', orderId: 'o', payload: {} };
  assert.equal(parseEnvelope(Buffer.from(JSON.stringify(ok)))?.type, 'OrderCreated');
  assert.equal(parseEnvelope(Buffer.from('not json')), undefined);
  assert.equal(parseEnvelope(Buffer.from(JSON.stringify({ ...ok, eventId: 42 }))), undefined);
  assert.equal(parseEnvelope(Buffer.from(JSON.stringify({ ...ok, payload: null }))), undefined);
});
