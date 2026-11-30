# order-service

**Authority for the order lifecycle**: the only service that changes the order state (event choreography, see ADR-01).

## Responsibility
- Create orders, accept/reject (staff), mark ready, cancel (customer, admin), expose order status.
- Owns the order state machine and its invariants; drives compensations through events.
- Not responsible for: stock (catalog), money (payment), couriers (delivery).

## State machine
`PENDING_PAYMENT → PAID → ACCEPTED → READY_FOR_PICKUP → ASSIGNED → IN_DELIVERY → DELIVERED`,
plus `CANCELLED` (customer, staff rejection, admin, payment failure) and `DELIVERY_FAILED`.
Customer cancellation allowed up to `READY_FOR_PICKUP`, then `409 ORDER_ALREADY_ASSIGNED`. Contract: `api/openapi/order.yaml`.
Transitions use optimistic locking (`WHERE state = ? AND version = ?`).

## Data
Schema `orders` (role `orders_svc`), migrations in `migrations/` (node-pg-migrate, plain SQL), applied at startup
under an advisory lock (safe with 2 replicas): `orders`, `order_lines`, `order_history`, `outbox`, `processed_events`.

## Events
Publishes (outbox + relay) `OrderCreated`, `OrderAccepted`, `OrderReady`, `OrderCancelled{reason, previousState}`.
Consumes from queue `order.events`: `PaymentSucceeded`, `PaymentFailed`, `CourierAssigned`, `DeliveryStarted`,
`DeliveryCompleted`, `DeliveryFailed` (state transitions) and `PaymentRefunded` (history row only).

## Current status — iteration 3
| Endpoint | Roles | Purpose |
|---|---|---|
| `POST /api/v1/orders` | customer | create (Idempotency-Key required), reserve stock at the catalog, `PENDING_PAYMENT` |
| `GET /api/v1/orders` | customer (own), staff, admin | paginated list, `?status=&page=&size=` |
| `GET /api/v1/orders/{id}` | owner customer, staff, admin | order with lines and history |
| `POST /api/v1/orders/{id}/accept` · `/ready` · `/reject` | staff | PAID→ACCEPTED · ACCEPTED→READY_FOR_PICKUP · PAID→CANCELLED |
| `POST /api/v1/orders/{id}/cancel` | owner customer, admin | cancel (409 `ORDER_ALREADY_ASSIGNED` / `ORDER_IN_DELIVERY`) |
| `GET /health/live` · `/health/ready` | — | process · database and broker (503 otherwise) |

- State machine: `src/stateMachine.ts` (pure `nextState`), table-driven tests in `src/stateMachine.test.ts`; the same
  function decides HTTP actions and incoming events.
- Each transition: conditional `UPDATE` (state + version), history row and outbox row in the same transaction.
- Events: dedup by `eventId` (`processed_events`), order row locked, transition applied only if valid; a stale or
  out-of-order event (e.g. `CourierAssigned` on a CANCELLED order) is acknowledged, logged as `stale_event` and counted.
- **Temporary** until Keycloak (iteration 4): `DEV_AUTH=true` reads the caller from `X-Dev-User`/`X-Dev-Role`.
- Every response carries `X-Correlation-Id` and `X-Instance`; events carry the correlation id of the HTTP request.

| Variable | Default | Meaning |
|---|---|---|
| `PGHOST` `PGDATABASE` `PGUSER` `PGPASSWORD` | — | database connection (role `orders_svc`) |
| `PG_POOL_MAX` | 10 | connection pool per replica |
| `AMQP_URL` | `amqp://guest:guest@rabbitmq:5672` | RabbitMQ |
| `CATALOG_URL` | `http://catalog-service:3000` | catalog base URL (2 s timeout, no retry) |
| `DEV_AUTH` | false | header identity until Keycloak |
| `PICKUP_ZONE` | `Shop back door` | sent in `OrderReady` |

## Checks
```bash
(cd ../../libs/common && npm ci && npm run build)   # once, and after each change of the library
npm ci && npm run typecheck && npm test               # static check + state machine tests (no database needed)
```
End-to-end scenarios (order → payment → delivery, cancellation, refund): root `README.md`.

Runs with 2 replicas in the target deployment.

## Run
```bash
npm install && npm run dev        # local, port 3000 (needs PostgreSQL reachable through the PG* variables)
docker compose up -d --build order-service
```
