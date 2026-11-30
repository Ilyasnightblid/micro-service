# CLAUDE.md — catalog-service

Read the root `CLAUDE.md` first. Contract: `api/openapi/catalog.yaml` + catalog operations in `api/asyncapi.yaml`.

## Role
Items, variants (size, colour), stock and reservations. Not responsible for order state or prices already charged.

## Data (schema `catalog`, role `catalog_svc`)
- `items(id uuid pk, name, description, category, price_cents, currency)`
- `variants(variant_id text pk, item_id fk, size, colour, stock int CHECK (stock >= 0))` — available quantity
- `reservations(id uuid pk, order_id uuid UNIQUE, status RESERVED|RELEASED, total_cents, created_at, released_at)`
- `reservation_lines(reservation_id fk, variant_id fk, quantity, unit_price_cents)`
- `processed_events`

## Rules
- Reservation is all-or-nothing in one transaction: for each line
  `UPDATE variants SET stock = stock - $q WHERE variant_id = $v AND stock >= $q`; any 0-row update ⇒ rollback, 409 `OUT_OF_STOCK`.
  The `CHECK (stock >= 0)` is the last safety net for invariant I4.
- Idempotent by `order_id` (UNIQUE): a second call returns 200 with the existing reservation.
- Release on `OrderCancelled` exactly once: `UPDATE reservations SET status='RELEASED' WHERE order_id=$1 AND status='RESERVED'`,
  then add the quantities back only if that update changed 1 row. Unknown order ⇒ ack, nothing to do.
- Prices returned by the reservation are the source of the order total.
- `/internal/v1/*` is not routed by Traefik; public reads need no token; writes need role `admin`.
- No expiry of reservations: an unpaid order is cancelled by the payment flow, which releases the stock.

## Status
Iteration 3 done: migrations + demo data, public/admin item routes, reservation endpoint, release on OrderCancelled.
Shared code (HTTP app, DB, outbox relay, consumer with retry/DLQ, temporary DEV_AUTH) lives in `libs/common`: use it, do not copy it.
