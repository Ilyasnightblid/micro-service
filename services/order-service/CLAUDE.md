# CLAUDE.md — order-service

Read the root `CLAUDE.md` first. Contract: `api/openapi/order.yaml` + Order* operations in `api/asyncapi.yaml`.

## Role
**Only owner of the order state.** Creates orders, applies every transition (HTTP actions and incoming events),
publishes Order* events. Not responsible for stock (catalog), money (payment), couriers (delivery), alerts (notification).
Never calls payment or delivery over HTTP: they react to events. Only synchronous call: catalog reservation.

## Data (schema `orders`, role `orders_svc`)
- `orders(id uuid pk, customer_id, state, version int, total_cents, currency, delivery_address jsonb,
  cancellation_reason, idempotency_key unique, request_hash, created_at, updated_at)`
- `order_lines(order_id fk, variant_id, quantity, unit_price_cents)`
- `order_history(order_id fk, state, at, by, reason)` — one row per transition
- `outbox`, `processed_events` (shapes in root CLAUDE.md)

## Transitions (the only place they are coded)
| From | To | Trigger |
|---|---|---|
| PENDING_PAYMENT | PAID / CANCELLED | PaymentSucceeded / PaymentFailed or cancel |
| PAID | ACCEPTED / CANCELLED | staff accept / staff reject or cancel |
| ACCEPTED | READY_FOR_PICKUP / CANCELLED | staff ready (publish OrderReady) / cancel |
| READY_FOR_PICKUP | ASSIGNED / CANCELLED | CourierAssigned / cancel |
| ASSIGNED | IN_DELIVERY / CANCELLED | DeliveryStarted / admin cancel only |
| IN_DELIVERY | DELIVERED / DELIVERY_FAILED | DeliveryCompleted / DeliveryFailed |
Write one pure function `nextState(current, action, role)` + table-driven unit tests; the SQL layer only applies it
with `WHERE state = $current AND version = $version`. Every transition: history row + outbox row in the same transaction.

## Rules
- Create order: validate body (contract limits) → reserve stock (POST `/internal/v1/stock/reservations`, 2 s timeout,
  no retry; timeout ⇒ 503 `CATALOG_UNAVAILABLE`, nothing stored) → insert order PENDING_PAYMENT + OrderCreated.
  Prices and total come from the reservation response, never from the client.
- Idempotency-Key: same key + same body hash ⇒ return the stored 201; different body ⇒ 422. Keep 24 h.
- Repeating a transition already applied ⇒ 200 with the current order (idempotent by state).
- Lost race (0 rows updated) ⇒ re-read and answer 409 with the precise code (`ORDER_ALREADY_ASSIGNED`, `ORDER_IN_DELIVERY`,
  `INVALID_TRANSITION`).
- Events on a final state or invalid transition: ack, log `stale_event`, increment `stale_events_total`, no change.
- PaymentRefunded: no state change, add a history row.
- Scope: customer sees only `customer_id = token.sub` (else 404); staff and admin see all.

## Status
Iteration 2 done: migrations, state machine + tests, HTTP API, outbox rows written (not published).
Temporary switches to remove later: `DEV_AUTH` (src/auth.ts, replaced by JWT validation in iteration 4) and
`CATALOG_STUB` (src/catalog.ts, removed when catalog implements the reservation endpoint in iteration 3).
Next (iteration 3): outbox relay, consumers of Payment*/CourierAssigned/Delivery* events (reuse `nextState`).
