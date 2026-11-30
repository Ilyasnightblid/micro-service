# CLAUDE.md — payment-service

Read the root `CLAUDE.md` first. Contracts: `api/openapi/payment.yaml`, `api/openapi/payment-simulator.yaml`,
payment operations in `api/asyncapi.yaml`.

## Role
Charges and refunds through the payment provider (a separate `payment-simulator` container). Read-only HTTP API.
Not responsible for the order state: it only publishes Payment* events.

## Data (schema `payment`, role `payment_svc`)
- `transactions(id uuid pk, order_id, customer_id, type CHARGE|REFUND, status PENDING|SUCCEEDED|FAILED,
  amount_cents, currency, attempts, failure_reason, created_at)`, `UNIQUE(order_id, type)`
- `cancelled_orders(order_id pk, at)` — OrderCancelled received before or during the charge
- `outbox`, `processed_events`

## Rules
- OrderCreated ⇒ charge: provider call with `Idempotency-Key = orderId`, timeout 5 s, 3 attempts (retry after 1 s, 2 s)
  on 503/timeout only; 402 is final. Success ⇒ PaymentSucceeded; failure ⇒ PaymentFailed (reason).
- OrderCancelled ⇒ record in `cancelled_orders`; if a CHARGE succeeded ⇒ refund (`Idempotency-Key = orderId`) ⇒ PaymentRefunded.
  If OrderCreated arrives after the cancellation: never charge. If a charge succeeds after the cancellation: refund
  immediately (invariant I3: exactly one refund).
- Refund failing 3 times ⇒ reject the message ⇒ retry queue ⇒ DLQ (admin replays). Never lose a refund.
- Metric `compensations_total` (refunds) — used by experiments.
- Scope: customer sees only transactions whose `customer_id = token.sub` (else 404); admin sees all.

## Status
Iteration 3 done: charge/refund consumers, provider client, outbox, read API; simulator in services/payment-simulator.
Metric counters are in memory (`counters` in src/payments.ts) until Prometheus (iteration 5).
Shared code (HTTP app, DB, outbox relay, consumer with retry/DLQ, temporary DEV_AUTH) lives in `libs/common`: use it, do not copy it.
