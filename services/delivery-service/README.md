# delivery-service

**Delivery & logistics**: automatic courier assignment and delivery tracking.

## Responsibility
- On `OrderReady`, assign one free courier atomically (`UPDATE couriers … WHERE status = 'FREE'` + `UNIQUE(order_id)`): no double assignment.
- No free courier → the message goes back through the retry queue (5 s); limit and admin alert to be decided (see CLAUDE.md).
- Courier actions on their own deliveries: start, end, problem (during delivery). Contract: `api/openapi/delivery.yaml`.
- On `OrderCancelled`, cancel the assignment and free the courier; remember cancelled orders so a late `OrderReady` is ignored.

## Data
Schema `delivery`: couriers, deliveries, cancelled orders, outbox, processed events.

## Events
Consumes `OrderReady`, `OrderCancelled`. Publishes `CourierAssigned`, `DeliveryStarted`, `DeliveryCompleted`, `DeliveryFailed`.

## Current status — iteration 3
| Endpoint | Roles | Purpose |
|---|---|---|
| `GET /api/v1/deliveries/mine` | courier | own deliveries (`?state=&page=&size=`) |
| `GET /api/v1/deliveries/{id}` | assigned courier, staff, admin | one delivery |
| `POST /api/v1/deliveries/{id}/start` · `/end` · `/problem` | assigned courier | ASSIGNED→IN_DELIVERY · →DELIVERED · →FAILED |
| `GET /api/v1/couriers` · `POST /api/v1/couriers` | admin | list, register (409 `COURIER_EXISTS`) |
| `GET /health/live` · `/health/ready` | — | process · database and broker |

- Queue `delivery.events` (`order.ready`, `order.cancelled`); publishes through its outbox.
- Assignment: the FREE courier free for the longest time, `FOR UPDATE SKIP LOCKED`; partial unique indexes: one
  non-cancelled delivery per order and one active delivery per courier (I1). Safe with 2 replicas.
- **No free courier (decision):** the event is retried every 5 s **without limit** — it is a normal situation at peak, not
  a failure — and each retry logs a warning (`event postponed`). Other errors: 3 attempts, then the DLQ.
- Cancellation: an ASSIGNED delivery becomes CANCELLED and its courier FREE; IN_DELIVERY is left alone (the order-service
  refuses that cancellation). A late `OrderReady` for a cancelled order is ignored.
- Demo couriers (first migration): `c0000000-0000-4000-8000-000000000001` to `...0003` (same ids in Keycloak later).

## Checks
```bash
(cd ../../libs/common && npm ci && npm run build)   # once, and after each change of the library
npm ci && npm run typecheck && npm test
```
