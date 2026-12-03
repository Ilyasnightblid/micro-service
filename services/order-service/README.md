# order-service

**Authority for the order lifecycle**: the only service that changes the order state (event choreography, ADR-01).
Contract: `api/openapi/order.yaml`. Runs with 2 replicas.

## Responsibility
- Create orders (stock reserved synchronously with the catalog, payment asynchronous), staff accept/reject/ready,
  customer and admin cancellation, order tracking with history.
- Owns the state machine (`src/state-machine.ts`, table-driven tests in `test/`) and applies every incoming event
  against it; late or repeated events are acknowledged and counted as stale.
- Not responsible for stock (catalog), money (payment), couriers (delivery).

## State machine
`PENDING_PAYMENT → PAID → ACCEPTED → READY_FOR_PICKUP → ASSIGNED → IN_DELIVERY → DELIVERED`, plus the final states
`CANCELLED` (customer, staff rejection, admin, payment failure) and `DELIVERY_FAILED`.
Customer cancellation up to `READY_FOR_PICKUP`, then `409 ORDER_ALREADY_ASSIGNED`; admin also cancels `ASSIGNED`;
nobody cancels `IN_DELIVERY` (`409 ORDER_IN_DELIVERY`). Transitions use optimistic concurrency
(`WHERE state = ? AND version = ?`); the loser of a race gets 409.

## Endpoints
| Endpoint | Access | Result |
|---|---|---|
| `POST /api/v1/orders` (`Idempotency-Key` UUID) | customer | 201 `PENDING_PAYMENT`; replay 201; 422 key reused; 409 `OUT_OF_STOCK`; 503 `CATALOG_UNAVAILABLE` |
| `GET /api/v1/orders?status&page&size` | customer (own), staff, admin | page of orders |
| `GET /api/v1/orders/{id}` | owner customer, staff, admin | order with lines and history, 404 outside scope |
| `POST /api/v1/orders/{id}/accept` | staff | PAID → ACCEPTED |
| `POST /api/v1/orders/{id}/reject` `{reason}` | staff | PAID → CANCELLED (`STAFF_REJECTED`, refund follows) |
| `POST /api/v1/orders/{id}/ready` | staff | ACCEPTED → READY_FOR_PICKUP (courier assigned automatically) |
| `POST /api/v1/orders/{id}/cancel` `{reason?}` | owner customer, admin | → CANCELLED |
| `GET /health/live`, `/health/ready`, `/metrics` | not routed | probes (ready = database + broker), Prometheus |

The order id is derived from the `Idempotency-Key`, so concurrent retries of one request reserve stock once.
Catalog call: 2 s timeout, no retry; prices and total come from the catalog.

## Data (schema `orders`)
`orders` (state, version, `UNIQUE(idempotency_key)`), `order_lines`, `order_history`, `outbox`, `processed_events`.

## Events
Consumes `PaymentSucceeded`, `PaymentFailed`, `PaymentRefunded`, `CourierAssigned`, `Delivery*` (queue `order.events`).
Publishes `OrderCreated`, `OrderAccepted`, `OrderReady`, `OrderCancelled{reason, previousState}` (outbox).

## Metrics
`orders_created_total`, `order_transitions_total{from,to,source}`, `orders_cancelled_total{reason}`,
`stale_events_total{type}`, `order_state_propagation_seconds` (event occurredAt → state stored),
plus the shared HTTP and messaging metrics.

## Run
```bash
npm install && npx tsc --noEmit && npm test     # static check + state machine tests
docker compose up -d --build order-service
```
