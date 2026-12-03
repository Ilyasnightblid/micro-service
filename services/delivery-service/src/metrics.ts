/**
 * Business metrics of the delivery-service (scraped by Prometheus on /metrics).
 */

import type pg from 'pg';
import { Counter, Gauge } from '@shop/common';

/** Couriers assigned to an order (CourierAssigned published). */
export const assignments = new Counter({
  name: 'courier_assignments_total',
  help: 'Couriers assigned to orders',
});

/** Delivery transitions by target state (IN_DELIVERY, DELIVERED, FAILED, CANCELLED). */
export const deliveryTransitions = new Counter({
  name: 'delivery_transitions_total',
  help: 'Delivery state transitions, by target state',
  labelNames: ['to'],
});

/**
 * Orders ready for pickup and couriers free, read from the database at each scrape.
 * A failed query keeps the last value, so /metrics still answers while the database is down.
 */
export function registerStateGauges(pool: pg.Pool): void {
  const countGauge = (name: string, help: string, sql: string) => new Gauge({
    name,
    help,
    async collect() {
      try {
        const { rows: [r] } = await pool.query<{ n: string }>(sql);
        this.set(Number(r.n));
      } catch {
        // keep the last value
      }
    },
  });
  countGauge('orders_waiting_for_courier', 'Orders ready for pickup that wait for a free courier',
    'SELECT COUNT(*) AS n FROM pending_assignments');
  countGauge('couriers_free', 'Couriers whose status is FREE',
    `SELECT COUNT(*) AS n FROM couriers WHERE status = 'FREE'`);
}
