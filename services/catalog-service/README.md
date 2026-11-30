# catalog-service

**Catalog & inventory**: items, variants (size, colour), stock, reservations.

## Responsibility
- Browse items (public), manage catalog (admin).
- Reserve stock synchronously for order-service (`POST /internal/v1/stock/reservations`, all-or-nothing, idempotent by orderId).
- Release the reservation exactly once on `OrderCancelled`. Contract: `api/openapi/catalog.yaml`.

## Data
Schema `catalog`: items, variants, reservations, reservation lines, processed events.

## Events
Consumes `OrderCancelled`. Publishes nothing.

## Current status — iteration 3
| Endpoint | Roles | Purpose |
|---|---|---|
| `GET /api/v1/items` · `GET /api/v1/items/{id}` | public | browse (`?category=&page=&size=`), stock per variant |
| `POST /api/v1/items` · `PATCH /api/v1/items/{id}` | admin | create (409 `SKU_EXISTS`), change name, price or stock |
| `POST /internal/v1/stock/reservations` | backend only | reserve all lines or nothing (409 `OUT_OF_STOCK`, 400 unknown variant); 201 new, 200 existing |
| `GET /health/live` · `/health/ready` | — | process · database and broker |

- Reservation: one transaction, one conditional decrement per variant (`stock >= q`), variants locked in sorted order
  (no deadlock between concurrent orders); `CHECK (stock >= 0)` as last safety net (I4).
- Queue `catalog.events` (`order.cancelled`): releases the stock exactly once (guard: `RESERVED -> RELEASED` update).
- Demo data in the first migration: 6 items, 13 variants (e.g. `TSHIRT-BLUE-M` 19.99 €, `JACKET-BLACK-M` only 3 in stock).

## Checks
```bash
(cd ../../libs/common && npm ci && npm run build)   # once, and after each change of the library
npm ci && npm run typecheck
```
