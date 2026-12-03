# CLAUDE.md — delivery-service

Read the root `CLAUDE.md` first. Contract: `api/openapi/delivery.yaml` + delivery operations in `api/asyncapi.yaml`.

## Role
Couriers, automatic assignment, delivery progress. Couriers never accept missions: assignment is automatic.
Not responsible for the order state: it publishes CourierAssigned / Delivery* events.

## Data (schema `delivery`, role `delivery_svc`)
- `couriers(id text pk /* Keycloak sub */, name, phone, status FREE|BUSY|OFF)`
- `deliveries(id uuid pk, order_id uuid, courier_id fk, state ASSIGNED|IN_DELIVERY|DELIVERED|FAILED|CANCELLED,
  pickup_zone, delivery_address jsonb, assigned_at, started_at, ended_at, failure_reason)`
  with partial unique indexes: one non-cancelled delivery per order, one active delivery per courier (invariant I1)
- `pending_assignments(order_id pk, pickup_zone, delivery_address, correlation_id, created_at)` — orders waiting for a courier
- `cancelled_orders(order_id pk)` — so a late OrderReady is ignored
- `outbox`, `processed_events`

## Rules
- OrderReady ⇒ if the order is in `cancelled_orders`: ack, nothing. Else, in one transaction: add it to
  `pending_assignments`, then `assignWaitingOrders` (oldest waiting order + FREE courier, both `FOR UPDATE SKIP LOCKED`,
  insert the delivery, write CourierAssigned to the outbox).
- No free courier ⇒ the order stays in `pending_assignments` (decision closing the V2 gap: waiting for a courier is a
  business state, not a failure, so it never goes to the retry queue or the DLQ). It is assigned as soon as a courier is
  FREE: end, problem, cancelled assignment, courier registered, and a 5 s sweep per replica as a safety net.
- OrderCancelled ⇒ record in `cancelled_orders`, remove from `pending_assignments`; if a delivery is ASSIGNED ⇒ CANCELLED +
  courier FREE (then assign a waiting order). IN_DELIVERY ⇒ nothing (order-service already refuses that cancellation).
- start (ASSIGNED→IN_DELIVERY), end (IN_DELIVERY→DELIVERED, courier FREE), problem (IN_DELIVERY→FAILED, courier FREE):
  only the assigned courier (`courier_id = token.sub`), else 404; conditional updates on state.
- Runs with 2 replicas: every rule above must stay correct with two consumers on the same queue.

## Status
Implemented: migrations (couriers courier1..4 seeded with their Keycloak ids), waiting list and automatic assignment,
courier endpoints with role and scope checks, admin courier endpoints, metrics.
