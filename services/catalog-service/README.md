# catalog-service

**Catalog & inventory**: items, variants (size, colour), stock, reservations. Contract: `api/openapi/catalog.yaml`.

## Responsibility
- Browse items (public, no token), create and update items (admin).
- Reserve stock synchronously for order-service (`POST /internal/v1/stock/reservations`): all lines or nothing,
  idempotent by `orderId`, prices taken from the catalog. Variants are locked in a fixed order (no deadlock).
- Release a reservation exactly once on `OrderCancelled` (invariant I4). Stock never becomes negative.

## Endpoints
| Endpoint | Access | Result |
|---|---|---|
| `GET /api/v1/items?category&page&size` | public | page of items with variants and stock |
| `GET /api/v1/items/{itemId}` | public | item, 404 |
| `POST /api/v1/items` | admin | 201 item, 409 `SKU_EXISTS` |
| `PATCH /api/v1/items/{itemId}` | admin | 200 item (name, price, stock of existing variants), 404 |
| `POST /internal/v1/stock/reservations` | backend network only | 201 new / 200 existing, 409 `OUT_OF_STOCK`, 400 unknown variant |
| `GET /health/live`, `/health/ready`, `/metrics` | not routed | probes (ready = database + broker), Prometheus |

## Data (schema `catalog`)
`items`, `variants` (stock, `CHECK stock >= 0`), `reservations` (`UNIQUE(order_id)`, RESERVED → RELEASED),
`reservation_lines`, `processed_events`. Migrations in `migrations/`, applied at startup:
`…_create-tables` (5 named variants used in the examples) and `…_demo-catalog` (400 demo items × 5 variants,
1,000 units each, for the experiments).

## Events
Consumes `OrderCancelled` (queue `catalog.events`). Publishes nothing.

## Metrics
`stock_reservations_total{result}` (reserved, replayed, out_of_stock, unknown_variant), `stock_releases_total`,
plus the shared HTTP and messaging metrics (`libs/common`).

## Run
```bash
npm install && npx tsc --noEmit                 # static check
docker compose up -d --build catalog-service    # on the server
```
