/**
 * Table-driven tests of the order state machine (docs/architecture-v2.md §1.3, rules R3 and I2).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextState, type TransitionAction } from '../src/state-machine.js';
import { ORDER_STATES, type OrderState, type Role } from '../src/types.js';

type Case = [OrderState, TransitionAction, Role, OrderState | string];

// [from, action, role, expected next state or error code]
const cases: Case[] = [
  ['PENDING_PAYMENT', 'payment_succeeded', 'admin', 'PAID'],
  ['PENDING_PAYMENT', 'payment_failed', 'admin', 'CANCELLED'],
  ['PENDING_PAYMENT', 'cancel', 'customer', 'CANCELLED'],
  ['PAID', 'accept', 'staff', 'ACCEPTED'],
  ['PAID', 'reject', 'staff', 'CANCELLED'],
  ['PAID', 'cancel', 'customer', 'CANCELLED'],
  ['ACCEPTED', 'ready', 'staff', 'READY_FOR_PICKUP'],
  ['ACCEPTED', 'cancel', 'customer', 'CANCELLED'],
  ['READY_FOR_PICKUP', 'courier_assigned', 'admin', 'ASSIGNED'],
  ['READY_FOR_PICKUP', 'cancel', 'customer', 'CANCELLED'],
  ['ASSIGNED', 'delivery_started', 'admin', 'IN_DELIVERY'],
  ['ASSIGNED', 'cancel', 'admin', 'CANCELLED'],
  ['ASSIGNED', 'cancel', 'customer', 'ORDER_ALREADY_ASSIGNED'],
  ['IN_DELIVERY', 'delivery_completed', 'admin', 'DELIVERED'],
  ['IN_DELIVERY', 'delivery_failed', 'admin', 'DELIVERY_FAILED'],
  ['IN_DELIVERY', 'cancel', 'admin', 'ORDER_IN_DELIVERY'],
  ['IN_DELIVERY', 'cancel', 'customer', 'ORDER_IN_DELIVERY'],
  ['PENDING_PAYMENT', 'accept', 'staff', 'INVALID_TRANSITION'],
  ['ACCEPTED', 'accept', 'staff', 'INVALID_TRANSITION'],
  ['PAID', 'ready', 'staff', 'INVALID_TRANSITION'],
  ['ACCEPTED', 'reject', 'staff', 'INVALID_TRANSITION'],
  ['PAID', 'courier_assigned', 'admin', 'INVALID_TRANSITION'],
];

for (const [from, action, role, expected] of cases) {
  test(`${from} --${action} (${role})--> ${expected}`, () => {
    const result = nextState(from, action, role);
    if (ORDER_STATES.includes(expected as OrderState)) {
      assert.equal(result.allowed, true);
      assert.equal(result.allowed && result.nextState, expected);
    } else {
      assert.equal(result.allowed, false);
      assert.equal(!result.allowed && result.errorCode, expected);
    }
  });
}

test('I2: no action leaves a final state', () => {
  const actions: TransitionAction[] = [
    'accept', 'reject', 'ready', 'cancel', 'payment_succeeded', 'payment_failed',
    'courier_assigned', 'delivery_started', 'delivery_completed', 'delivery_failed',
  ];
  for (const final of ['DELIVERED', 'CANCELLED', 'DELIVERY_FAILED'] as const) {
    for (const action of actions) {
      for (const role of ['customer', 'staff', 'courier', 'admin'] as const) {
        assert.equal(nextState(final, action, role).allowed, false, `${final} ${action} ${role}`);
      }
    }
  }
});

test('transitions that publish an event name it and its routing key', () => {
  const ready = nextState('ACCEPTED', 'ready', 'staff');
  assert.ok(ready.allowed);
  assert.equal(ready.eventType, 'OrderReady');
  assert.equal(ready.routingKey, 'order.ready');
  const paid = nextState('PENDING_PAYMENT', 'payment_succeeded', 'admin');
  assert.ok(paid.allowed);
  assert.equal(paid.eventType, '');
});
