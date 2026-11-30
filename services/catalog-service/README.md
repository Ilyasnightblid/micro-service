# catalog-service

**Catalog & inventory**: items, variants (size, colour), stock, reservations.

## Responsibility
- Browse items (public), manage catalog (admin).
- Reserve stock synchronously for order-service (`POST /internal/v1/stock/reservations`, all-or-nothing, idempotent by orderId).
- Release the reservation exactly once on `OrderCancelled`. Contract: `api/openapi/catalog.yaml`.

## Data (target)
Schema `catalog`: items, variants, reservations, reservation lines, processed events.

## Events (target)
Consumes `OrderCancelled`. Publishes nothing.

## Current status — iteration 1 (skeleton)
| Endpoint | Purpose |
|---|---|
| `GET /health/live`, `GET /health/ready` | health |
| `GET /api/v1/items` | placeholder `{ "items": [] }`, header `X-Instance` |

## Run
```bash
npm install && npm run dev
docker compose up -d --build catalog-service
```
