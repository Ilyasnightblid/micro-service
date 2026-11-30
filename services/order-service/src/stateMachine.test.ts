// Table-driven tests of the order state machine: node --test (Node 24 runs TypeScript directly).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextState, ORDER_STATES, type Action, type Actor, type OrderState, type TransitionResult } from './stateMachine.ts';

const apply = (to: OrderState, cancellationReason?: string): TransitionResult =>
  (cancellationReason ? { kind: 'apply', to, cancellationReason } : { kind: 'apply', to }) as TransitionResult;
const already: TransitionResult = { kind: 'alreadyApplied' };
const refused = (code: string): TransitionResult => ({ kind: 'refused', code }) as TransitionResult;
const invalid = refused('INVALID_TRANSITION');

// Every (state, action, actor) whose expected result differs from INVALID_TRANSITION.
// Anything not listed must be refused with INVALID_TRANSITION (checked by the exhaustive test below).
const cases: Array<[OrderState, Action, Actor, TransitionResult]> = [
  // Happy path (Google Doc 1.3)
  ['PENDING_PAYMENT', 'paymentSucceeded', 'system', apply('PAID')],
  ['PAID', 'accept', 'staff', apply('ACCEPTED')],
  ['ACCEPTED', 'ready', 'staff', apply('READY_FOR_PICKUP')],
  ['READY_FOR_PICKUP', 'courierAssigned', 'system', apply('ASSIGNED')],
  ['ASSIGNED', 'deliveryStarted', 'system', apply('IN_DELIVERY')],
  ['IN_DELIVERY', 'deliveryCompleted', 'system', apply('DELIVERED')],
  ['IN_DELIVERY', 'deliveryFailed', 'system', apply('DELIVERY_FAILED')],
  // Cancellations and compensations
  ['PENDING_PAYMENT', 'paymentFailed', 'system', apply('CANCELLED', 'PAYMENT_FAILED')],
  ['PAID', 'reject', 'staff', apply('CANCELLED', 'STAFF_REJECTED')],
  ['PENDING_PAYMENT', 'cancel', 'customer', apply('CANCELLED', 'CUSTOMER_REQUEST')],
  ['PAID', 'cancel', 'customer', apply('CANCELLED', 'CUSTOMER_REQUEST')],
  ['ACCEPTED', 'cancel', 'customer', apply('CANCELLED', 'CUSTOMER_REQUEST')],
  ['READY_FOR_PICKUP', 'cancel', 'customer', apply('CANCELLED', 'CUSTOMER_REQUEST')],
  ['ASSIGNED', 'cancel', 'customer', refused('ORDER_ALREADY_ASSIGNED')],
  ['IN_DELIVERY', 'cancel', 'customer', refused('ORDER_IN_DELIVERY')],
  ['PENDING_PAYMENT', 'cancel', 'admin', apply('CANCELLED', 'ADMIN_REQUEST')],
  ['PAID', 'cancel', 'admin', apply('CANCELLED', 'ADMIN_REQUEST')],
  ['ACCEPTED', 'cancel', 'admin', apply('CANCELLED', 'ADMIN_REQUEST')],
  ['READY_FOR_PICKUP', 'cancel', 'admin', apply('CANCELLED', 'ADMIN_REQUEST')],
  ['ASSIGNED', 'cancel', 'admin', apply('CANCELLED', 'ADMIN_REQUEST')],
  ['IN_DELIVERY', 'cancel', 'admin', refused('ORDER_IN_DELIVERY')],
  // Idempotent by state: repeating an applied transition
  ['PAID', 'paymentSucceeded', 'system', already],
  ['ACCEPTED', 'accept', 'staff', already],
  ['READY_FOR_PICKUP', 'ready', 'staff', already],
  ['ASSIGNED', 'courierAssigned', 'system', already],
  ['IN_DELIVERY', 'deliveryStarted', 'system', already],
  ['DELIVERED', 'deliveryCompleted', 'system', already],
  ['DELIVERY_FAILED', 'deliveryFailed', 'system', already],
  ['CANCELLED', 'cancel', 'customer', already],
  ['CANCELLED', 'cancel', 'admin', already],
  ['CANCELLED', 'reject', 'staff', already],
  ['CANCELLED', 'paymentFailed', 'system', already],
];

const ACTIONS: Action[] = [
  'accept', 'reject', 'ready', 'cancel', 'paymentSucceeded', 'paymentFailed',
  'courierAssigned', 'deliveryStarted', 'deliveryCompleted', 'deliveryFailed',
];
const ACTOR_OF: Record<Action, Actor[]> = {
  accept: ['staff'], reject: ['staff'], ready: ['staff'], cancel: ['customer', 'admin'],
  paymentSucceeded: ['system'], paymentFailed: ['system'], courierAssigned: ['system'],
  deliveryStarted: ['system'], deliveryCompleted: ['system'], deliveryFailed: ['system'],
};

for (const [state, action, actor, expected] of cases) {
  test(`${state} + ${action} by ${actor}`, () => {
    assert.deepEqual(nextState(state, action, actor), expected);
  });
}

test('every other (state, action, actor) is INVALID_TRANSITION', () => {
  const listed = new Set(cases.map(([s, a, r]) => `${s}|${a}|${r}`));
  for (const state of ORDER_STATES)
    for (const action of ACTIONS)
      for (const actor of ACTOR_OF[action])
        if (!listed.has(`${state}|${action}|${actor}`))
          assert.deepEqual(nextState(state, action, actor), invalid, `${state} + ${action} by ${actor}`);
});

test('invariant I2: no transition leaves a final state', () => {
  for (const state of ['DELIVERED', 'CANCELLED', 'DELIVERY_FAILED'] as const)
    for (const action of ACTIONS)
      for (const actor of ACTOR_OF[action])
        assert.notEqual(nextState(state, action, actor).kind, 'apply', `${state} + ${action}`);
});
