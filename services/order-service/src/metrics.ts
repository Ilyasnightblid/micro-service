/**
 * Business metrics of the order-service (scraped by Prometheus on /metrics).
 * They feed the indicators of section 1.4: order-creation throughput, transitions,
 * stale events and state propagation delay.
 */

import { Counter, Histogram } from '@shop/common';

/** Orders created (201 with a new order, idempotent replays not counted). */
export const ordersCreated = new Counter({
  name: 'orders_created_total',
  help: 'Orders created',
});

/** Every applied transition, by source: an HTTP request (staff, customer, admin) or an incoming event. */
export const orderTransitions = new Counter({
  name: 'order_transitions_total',
  help: 'Order state transitions applied',
  labelNames: ['from', 'to', 'source'],
});

/** Cancellations by reason (CUSTOMER_REQUEST, STAFF_REJECTED, ADMIN_REQUEST, PAYMENT_FAILED). */
export const ordersCancelled = new Counter({
  name: 'orders_cancelled_total',
  help: 'Orders cancelled, by reason',
  labelNames: ['reason'],
});

/** Events acknowledged without effect: final state or transition no longer valid (late or repeated). */
export const staleEvents = new Counter({
  name: 'stale_events_total',
  help: 'Events ignored because the order state no longer allows them',
  labelNames: ['type'],
});

/** Delay between an event being produced (occurredAt) and the new order state being stored here. */
export const propagationDelay = new Histogram({
  name: 'order_state_propagation_seconds',
  help: 'Delay from event occurredAt to the order state change being visible',
  labelNames: ['type'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60],
});
