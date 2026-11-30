import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, DELIVERY_STATES, type CourierAction, type DeliveryState } from './transitions.ts';

const expected: Record<CourierAction, Partial<Record<DeliveryState, string>>> = {
  start: { ASSIGNED: 'apply:IN_DELIVERY', IN_DELIVERY: 'alreadyApplied' },
  end: { IN_DELIVERY: 'apply:DELIVERED', DELIVERED: 'alreadyApplied' },
  problem: { IN_DELIVERY: 'apply:FAILED', FAILED: 'alreadyApplied' },
};

for (const action of ['start', 'end', 'problem'] as const) {
  for (const state of DELIVERY_STATES) {
    const want = expected[action][state] ?? 'refused';
    test(`${action} on ${state} -> ${want}`, () => {
      const d = decide(state, action);
      assert.equal(d.kind === 'apply' ? `apply:${d.to}` : d.kind, want);
    });
  }
}

test('end and problem free the courier, start does not', () => {
  assert.equal((decide('ASSIGNED', 'start') as { freesCourier: boolean }).freesCourier, false);
  assert.equal((decide('IN_DELIVERY', 'end') as { freesCourier: boolean }).freesCourier, true);
  assert.equal((decide('IN_DELIVERY', 'problem') as { freesCourier: boolean }).freesCourier, true);
});

test('a CANCELLED delivery can never be started (admin cancelled the order)', () => {
  assert.equal(decide('CANCELLED', 'start').kind, 'refused');
});
