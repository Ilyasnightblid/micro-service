# payment-service

**Payments (simulated provider)**: charge and refund, both idempotent (`Idempotency-Key` = `orderId`).
Contracts: `api/openapi/payment.yaml`, `api/openapi/payment-simulator.yaml`.

## Responsibility
- Charge on `OrderCreated`: 5 s timeout, 3 attempts (retries after 1 s and 2 s) on 503/timeout, 402 is final;
  then `PaymentSucceeded` or `PaymentFailed` (`DECLINED`, `PROVIDER_UNAVAILABLE`).
- Refund on `OrderCancelled` when the charge succeeded, then `PaymentRefunded` (compensation, rule R4).
  A cancellation received before the charge prevents it; a charge that succeeds after the cancellation is refunded
  at once (invariant I3: exactly one refund per cancelled paid order).
- Crash or provider failure half-way: the eventId is marked processed only at the end, so the redelivered message
  resumes (a PENDING charge is sent again with the same key; a failed refund is retried, then dead-lettered).
  Steps on the same order are serialised with a PostgreSQL advisory lock.

## Endpoints
| Endpoint | Access | Result |
|---|---|---|
| `GET /api/v1/payments?orderId=` | owner customer, admin | transactions of the order (oldest first), 404 if none in scope |
| `GET /health/live`, `/health/ready`, `/metrics` | not routed | probes (ready = database + broker), Prometheus |

## Data (schema `payment`)
`transactions` (`UNIQUE(order_id, type)`, status PENDING → SUCCEEDED | FAILED, attempts), `cancelled_orders`,
`outbox`, `processed_events`.

## Events
Consumes `OrderCreated`, `OrderCancelled` (queue `payment.events`).
Publishes `PaymentSucceeded`, `PaymentFailed`, `PaymentRefunded` (outbox).

## Metrics
`payments_total{type,status}`, `compensations_total` (refunds completed), plus the shared HTTP and messaging metrics.

## Run
```bash
npm install && npx tsc --noEmit
docker compose up -d --build payment-service payment-simulator
```
