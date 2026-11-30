# payment-service

**Payments (simulated provider)**: charge and refund, both idempotent (key = `orderId`).

## Responsibility
- Charge automatically on `OrderCreated`; bounded retries (3 attempts, 1 s / 2 s backoff, 5 s timeout) then `PaymentFailed`.
- Refund on `OrderCancelled` if charged; if the cancellation arrives first, record it and never charge (order-independent handling).
- Calls the separate `payment-simulator` container (configurable failure rate / outage). Contracts: `api/openapi/payment*.yaml`.

## Data
Schema `payment`: transactions (charges and refunds), cancelled orders, outbox, processed events.

## Events
Consumes `OrderCreated`, `OrderCancelled`. Publishes `PaymentSucceeded`, `PaymentFailed`, `PaymentRefunded`.

## Current status — iteration 3
| Endpoint | Roles | Purpose |
|---|---|---|
| `GET /api/v1/payments?orderId=` | owner customer, admin | charges and refunds of one order (404 outside scope) |
| `GET /health/live` · `/health/ready` | — | process · database and broker |

- Queue `payment.events` (`order.created`, `order.cancelled`); publishes through its outbox.
- Charge: provider called with `Idempotency-Key = orderId`, 5 s timeout, 3 attempts (1 s, 2 s) on 503/timeout; 402 is
  final. Result: `PaymentSucceeded` or `PaymentFailed{DECLINED|PROVIDER_UNAVAILABLE}`.
- Cancellation: recorded in `cancelled_orders`; a succeeded charge gets one REFUND row (`UNIQUE(order_id, type)`), then
  `PaymentRefunded`. Charge in progress during the cancellation: both transactions lock the charge row, so exactly one
  of them creates the refund (I3). OrderCreated after the cancellation: never charged.
- Refund impossible (provider down): the message is retried (5 s), then goes to `payment.events.dlq`; the REFUND row
  stays PENDING and a replay from the RabbitMQ UI finishes it. A refund is never lost.
- `processed_events` is written once the event had its full effect, so a half-processed message is retried, not skipped.
- Known limit: a charge that *timed out* 3 times may still have succeeded at the provider; it is reported as
  `PROVIDER_UNAVAILABLE` (the experiments inject 503s, which never charge).
- Provider: `services/payment-simulator` (failure injection with `FAILURE_RATE`, `DECLINE_RATE`, `LATENCY_MS`, `OUTAGE`).

## Checks
```bash
(cd ../../libs/common && npm ci && npm run build)   # once, and after each change of the library
npm ci && npm run typecheck
```
