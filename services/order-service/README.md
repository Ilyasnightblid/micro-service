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

## Events (target)
Publishes `OrderCreated`, `OrderAccepted`, `OrderReady`, `OrderCancelled{reason}`.
Consumes `Payment*`, `CourierAssigned`, `Delivery*`.

## Current status — iteration 2 (state machine + HTTP API)
| Endpoint | Roles | Purpose |
|---|---|---|
| `POST /api/v1/orders` | customer | create (Idempotency-Key required), reserve stock, `PENDING_PAYMENT` |
| `GET /api/v1/orders` | customer (own), staff, admin | paginated list, `?status=&page=&size=` |
| `GET /api/v1/orders/{id}` | owner customer, staff, admin | order with lines and history |
| `POST /api/v1/orders/{id}/accept` · `/ready` · `/reject` | staff | PAID→ACCEPTED · ACCEPTED→READY_FOR_PICKUP · PAID→CANCELLED |
| `POST /api/v1/orders/{id}/cancel` | owner customer, admin | cancel (409 `ORDER_ALREADY_ASSIGNED` / `ORDER_IN_DELIVERY`) |
| `GET /health/live` · `/health/ready` | — | process up · database reachable (503 otherwise) |

- State machine: `src/stateMachine.ts` (pure `nextState`), table-driven tests in `src/stateMachine.test.ts`.
- Each transition: conditional `UPDATE`, history row and outbox row in the same transaction.
- Outbox rows are written but **not published yet** (relay in iteration 3), so orders stay in `PENDING_PAYMENT`
  until payment exists. To exercise staff actions now, move an order by hand (see below).
- **Temporary** (removed later): `DEV_AUTH=true` reads the caller from the `X-Dev-User`/`X-Dev-Role` headers
  (Keycloak in iteration 4); `CATALOG_STUB=true` prices every variant at 19.99 € (catalog endpoint in iteration 3).
- Every response carries `X-Correlation-Id` and `X-Instance`.

| Variable | Default | Meaning |
|---|---|---|
| `PGHOST` `PGDATABASE` `PGUSER` `PGPASSWORD` | — | database connection (role `orders_svc`) |
| `PG_POOL_MAX` | 10 | connection pool per replica |
| `CATALOG_URL` | `http://catalog-service:3000` | catalog base URL (2 s timeout, no retry) |
| `CATALOG_STUB` | false | iteration 2: fake reservation |
| `DEV_AUTH` | false | iteration 2: header identity |
| `PICKUP_ZONE` | `Shop back door` | sent in `OrderReady` |

## Checks
```bash
npm install && npm run typecheck && npm test      # static check + state machine tests (no database needed)
```

## Try it (on the server, with `DEV_AUTH=true` in `.env`)
```bash
C='-H X-Dev-User:alice -H X-Dev-Role:customer'; S='-H X-Dev-User:bob -H X-Dev-Role:staff'
curl -s $C -H "Idempotency-Key: $(cat /proc/sys/kernel/random/uuid)" -H 'Content-Type: application/json' \
  -d '{"lines":[{"variantId":"TSHIRT-BLUE-M","quantity":2}],"deliveryAddress":{"street":"12 rue des Lilas","postalCode":"69003","city":"Lyon"}}' \
  localhost:8000/api/v1/orders                                  # 201 PENDING_PAYMENT, totalCents 3998
ID=<orderId from the answer>
curl -s $C localhost:8000/api/v1/orders/$ID                     # order + history
curl -s -X POST $S localhost:8000/api/v1/orders/$ID/accept      # 409 INVALID_TRANSITION (not PAID yet)
# Simulate PaymentSucceeded until iteration 3:
docker compose exec postgres psql -U postgres -d shop -c \
  "UPDATE orders.orders SET state='PAID', version=version+1 WHERE id='$ID'"
curl -s -X POST $S localhost:8000/api/v1/orders/$ID/accept      # 200 ACCEPTED (repeat: 200, idempotent)
curl -s -X POST $C localhost:8000/api/v1/orders/$ID/cancel      # 200 CANCELLED, reason CUSTOMER_REQUEST
docker compose exec postgres psql -U postgres -d shop -c 'SELECT type, routing_key FROM orders.outbox'
```

Runs with 2 replicas in the target deployment.

## Run
```bash
npm install && npm run dev        # local, port 3000 (needs PostgreSQL reachable through the PG* variables)
docker compose up -d --build order-service
```
