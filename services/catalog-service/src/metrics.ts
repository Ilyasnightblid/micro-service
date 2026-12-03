/**
 * Business metrics of the catalog-service (scraped by Prometheus on /metrics).
 */

import { Counter } from '@shop/common';

/** Reservation requests by result: reserved, replayed (same orderId), out_of_stock, unknown_variant. */
export const reservations = new Counter({
  name: 'stock_reservations_total',
  help: 'Stock reservation requests, by result',
  labelNames: ['result'],
});

/** Reservations released after OrderCancelled (invariant I4: exactly once per cancelled order). */
export const releases = new Counter({
  name: 'stock_releases_total',
  help: 'Reservations released after an order cancellation',
});
