# Experiments (docs/architecture-v2.md §6)

Scripts, dataset and expected outcomes of the five experiments. Run them **on the server**, from the repository root,
on a running stack (`scripts/deploy.sh`, then `scripts/smoke-test.sh`). Results go to `results/` (k6 summaries, reports);
compare them with the targets of §1.4 and record the analysis in the validation report.

**Environment:** one Linux host (4 vCPU, 8 GB RAM), Docker Compose, order-service ×2, delivery-service ×2, other
services ×1. **Dataset:** demo catalog (400 items × 5 variants = 2,005 variants, 1,000 units each) and the 20 test
users of `keycloak/realm-export.json` (password = username). **Tools:** `curl`, `jq`, Python 3.10+
(`pip install -r tests/experiments/requirements.txt`), k6 (installed, or run with the `grafana/k6` image automatically).
Prometheus is queried on `127.0.0.1:9090`, the RabbitMQ API on `127.0.0.1:15672`.

| # | Script | Duration |
|---|---|---|
| 1 | `exp1-concurrency/run.sh` | ~5 min |
| 2 | `exp2-load/run.sh` | ~12 min |
| 3 | `exp3-failure/run.sh [1\|2\|3\|4\|5]` | ~15 min (procedure and results: `exp3-failure/README.md`) |
| 4 | `exp4-rbac/run.sh` | ~1 min |
| 5 | `exp5-update/run.sh` | ~8 min (clean committed checkout: it builds v1.1.0 from `HEAD` + `v1.1.0.patch`) |

## 1. Concurrent transitions and repeated exchanges
`race.py`: 200 rounds, 10 in parallel. Even rounds send a customer cancellation and a staff acceptance at the same
instant on a PAID order; odd rounds send the cancellation at the moment the staff marks the order ready, racing with
the automatic assignment by two delivery-service replicas (an order that ends ASSIGNED is then cancelled by the admin,
which releases the courier). Every 10th round re-sends `POST /orders` with the same `Idempotency-Key`. Then 20
already processed messages (PaymentSucceeded, OrderReady) are republished with the same eventId, and
`invariants.sql` checks I1–I4 across the schemas.
**Expected:** every race has exactly one winner (`200` + `409`); replays return the same order; every invariant line
shows 0; refunds = cancelled paid orders.

## 2. Load levels and replication
`k6/load.js` (constant arrival rates, 3 minutes): load A = 5 orders/s + 25 reads/s + 1 acceptance/s; load B =
20 orders/s + 100 reads/s + 2 acceptances/s, with order-service ×2 then ×1. Traefik distributes the requests (round
robin); `exp2-*-prometheus.txt` shows the requests per replica, the p95 propagation delay, CPU and queue depth.
**Targets (load B, ×2):** errors < 1 %, p95 POST /orders < 500 ms, p95 GET /orders/{id} < 200 ms, p95 transition
< 300 ms, p95 propagation < 2 s. The k6 thresholds encode them (`✓`/`✗` in the summary). The gain of the second
replica is limited by the shared host and database: identify the bottleneck from the CPU lines.

## 3. Failure of a workflow step
While k6 creates 5 orders/s: run 1 stops payment-service for 60 s (orders stay PENDING_PAYMENT, OrderCreated waits in
`payment.events`, all PAID within 60 s after the restart, no double charge); run 2 makes the provider unavailable for
60 s (orders cancelled `PAYMENT_FAILED`, stock released, compensation counted); run 3 kills an order-service replica
(Traefik stops routing to it, < 1 % failed requests, healthy again < 30 s); run 4 freezes a replica (health check fails,
autoheal restarts it); run 5 stops RabbitMQ for 60 s (services that use it exit and are restarted until it is back,
unsent events wait in the outboxes, then every order completes). Runs 3 and 4 kill the container process from the
host (root or sudo). Step-by-step procedure, manual variants and measured results: `exp3-failure/README.md`.

## 4. Role-based access control
`exp4-rbac/test_rbac.py` (pytest): courier accepts an order (403), customer ends a delivery (403), courier B ends the
delivery of courier A (404), customer A reads customer B's order (404), staff creates an item (403), no token (401),
tampered token (401), expired token (401, `EXPIRED_TOKEN`), internal path from outside (404), plus cancel/reject/payments
denials. **Expected:** 100 % rejected with the listed code; each answer's correlation id is in the logs
(`docker compose logs | grep <id>`).

## 5. Update and rollback of one service
order-service 1.0.0 → 1.1.0 → 1.0.0 with `scripts/update.sh` (new replicas started and healthy before the old ones
stop) under load A. v1.1.0 adds the optional field `estimatedReadyAt` and a nullable column.
**Expected:** < 1 % failed requests, no lost order, no order stuck in PENDING_PAYMENT; the rollback needs no restore
because the migration is additive (v1.0.0 ignores the column).
