# CLAUDE.md — delivery-service

Read the root `CLAUDE.md` first. Contract: `api/openapi/delivery.yaml` + delivery operations in `api/asyncapi.yaml`.

## Role
Couriers, automatic assignment, delivery progress. Couriers never accept missions: assignment is automatic.
Not responsible for the order state: it publishes CourierAssigned / Delivery* events.

## Data (schema `delivery`, role `delivery_svc`)
- `couriers(id text pk /* Keycloak sub */, name, phone, status FREE|BUSY|OFF)`
- `deliveries(id uuid pk, order_id uuid, courier_id fk, state ASSIGNED|IN_DELIVERY|DELIVERED|FAILED|CANCELLED,
  pickup_zone, delivery_address jsonb, assigned_at, started_at, ended_at, failure_reason)`
  with a partial unique index: one non-cancelled delivery per order (invariant I1)
- `cancelled_orders(order_id pk)` — so a late OrderReady is ignored
- `outbox`, `processed_events`

## Rules
- OrderReady ⇒ if the order is in `cancelled_orders`: ack, nothing. Else, in one transaction: pick a FREE courier
  (`UPDATE couriers SET status='BUSY' WHERE id = (SELECT id FROM couriers WHERE status='FREE' LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id`),
  insert the delivery, write CourierAssigned to the outbox. Unique violation ⇒ already assigned ⇒ ack.
- No free courier ⇒ reject the message (retry queue, 5 s) — gap in the V2 document: decide the limit and document it
  (proposal: keep retrying, alert the admin when the message reaches the DLQ).
- OrderCancelled ⇒ record in `cancelled_orders`; if a delivery is ASSIGNED ⇒ CANCELLED + courier FREE. IN_DELIVERY ⇒ nothing
  (order-service already refuses that cancellation).
- start (ASSIGNED→IN_DELIVERY), end (IN_DELIVERY→DELIVERED, courier FREE), problem (IN_DELIVERY→FAILED, courier FREE):
  only the assigned courier (`courier_id = token.sub`), else 404; conditional updates on state.
- Runs with 2 replicas: every rule above must stay correct with two consumers on the same queue.

## Status
Iteration 3 done: migrations + 3 demo couriers, assignment consumer, courier and admin routes.
Decision on "no free courier": RetryLaterError, retried every 5 s without limit, warning logged (README).
Shared code (HTTP app, DB, outbox relay, consumer with retry/DLQ, temporary DEV_AUTH) lives in `libs/common`: use it, do not copy it.
