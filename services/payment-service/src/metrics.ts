/**
 * Business metrics of the payment-service (scraped by Prometheus on /metrics).
 */

import { Counter } from '@shop/common';

/** Provider calls finished, by type (CHARGE, REFUND) and status (SUCCEEDED, FAILED). */
export const payments = new Counter({
  name: 'payments_total',
  help: 'Charges and refunds finished, by type and status',
  labelNames: ['type', 'status'],
});

/** Compensations (rule R4): refunds of a captured payment after a cancellation. */
export const compensations = new Counter({
  name: 'compensations_total',
  help: 'Refunds completed for cancelled paid orders',
});
