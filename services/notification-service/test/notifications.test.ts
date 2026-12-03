/**
 * Tests of the notification rules and of the in-memory dedup.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NOTIFICATIONS, NOTIFICATION_BINDINGS, RecentIds } from '../src/notifications.js';

test('every bound routing key has a notification rule, and the 11 events are covered', () => {
  const toType = (key: string) => key.split('.').map((w) => w[0].toUpperCase() + w.slice(1)).join('');
  assert.equal(NOTIFICATION_BINDINGS.length, 11);
  for (const key of NOTIFICATION_BINDINGS) assert.ok(NOTIFICATIONS[toType(key)], key);
});

test('RecentIds detects repeats and evicts the oldest id past capacity', () => {
  const ids = new RecentIds(2);
  assert.equal(ids.seen('a'), false);
  assert.equal(ids.seen('a'), true);
  ids.seen('b');
  ids.seen('c');
  assert.equal(ids.seen('a'), false); // evicted
  assert.equal(ids.seen('c'), true);
});
