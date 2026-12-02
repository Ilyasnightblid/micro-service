# order-service

**Authority for the order lifecycle**: the only service that changes the order state (event choreography, see ADR-01).

## Responsibility
- Create orders, accept/reject (staff), mark ready, cancel (customer), expose order status.
- Owns the order state machine and its invariants; drives compensations through events.
- Not responsible for: stock (catalog), money (payment), couriers (delivery).

## State machine (target)
`PENDING_PAYMENT → PAID → ACCEPTED → READY_FOR_PICKUP → ASSIGNED → IN_DELIVERY → DELIVERED`,
plus `CANCELLED` (customer, staff rejection, admin, payment failure) and `DELIVERY_FAILED`.
Customer cancellation allowed up to `READY_FOR_PICKUP`, then `409 ORDER_ALREADY_ASSIGNED`. Contract: `api/openapi/order.yaml`.
Transitions use optimistic locking (`WHERE state = ? AND version = ?`).

## Data (target)
Schema `orders`: orders, order lines, state history, outbox, processed events.

## Events (target)
Publishes `OrderCreated`, `OrderAccepted`, `OrderReady`, `OrderCancelled{reason}`.
Consumes `Payment*`, `CourierAssigned`, `Delivery*`.

## Current status — iteration 2 (state machine + HTTP API)
| Endpoint | Purpose |
|---|---|
| `GET /health/live` | process is up |
| `GET /health/ready` | database reachable (`SELECT 1`) |
| `POST /api/v1/orders` | create order (`Idempotency-Key` required) |
| `GET /api/v1/orders` | list orders (paginated, filtered by `status`) |
| `GET /api/v1/orders/:id` | get full order (lines + history) |
| `POST /api/v1/orders/:id/accept` | staff: PAID → ACCEPTED |
| `POST /api/v1/orders/:id/reject` | staff: PAID → CANCELLED |
| `POST /api/v1/orders/:id/ready` | staff: ACCEPTED → READY_FOR_PICKUP |
| `POST /api/v1/orders/:id/cancel` | customer/admin: → CANCELLED |

- **Auth**: temporary headers `X-User-Id` / `X-User-Role` (Keycloak JWT in step 4).
- **Catalog**: stubbed (fixed 19.99 EUR per item, real call in iteration 3).
- **Outbox**: rows written in the same transaction, relay to RabbitMQ in iteration 3.
- **Migrations**: SQL files in `migrations/`, applied at startup.

Runs with 2 replicas in the target deployment.

## Run
```bash
npm install && npm run dev        # local, port 3000 (needs DATABASE_URL)
docker compose up -d --build order-service
```
