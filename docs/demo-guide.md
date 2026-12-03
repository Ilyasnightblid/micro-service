# Demonstration guide

Everything needed to show what the platform does: links and accounts, a step-by-step demonstration of the brief's
journeys, and for each step what to watch in the interface, the logs, Grafana and RabbitMQ. Installation and
operations are in `operations.md`; the five measured experiments in `../tests/experiments/README.md`.

Commands are given for the **local Windows PC** (PowerShell, Docker Desktop, `SHOP_HOSTNAME=shop.localhost`).
On the VPS, replace `shop.localhost` with your `SHOP_HOSTNAME` and reach the admin UIs through the SSH tunnel of
`operations.md` §3. Run every command from the repository folder:
```powershell
cd C:\Users\Administrator\Documents\micro-service
```

## 1. Start, check, stop

```powershell
docker compose up -d --wait            # start everything (first time: scripts/deploy.sh --build, operations.md §2)
docker compose ps                      # 17 containers, all "healthy" (pg-backup has no health check)
docker compose stop                    # stop, data kept;  docker compose down -v = wipe all data
```
After a cold start of Docker Desktop, the Node.js services may restart a few times during the first 20 seconds:
they start before RabbitMQ is ready, exit, and are restarted by Docker until the broker answers. This is the
designed recovery (operations.md §5), not a fault.

## 2. Links and accounts

| What | Link | Login |
|---|---|---|
| **Shop (demo SPA)** | https://shop.localhost/ | test accounts below |
| Keycloak admin console (users, roles, sessions) | https://auth.shop.localhost/admin/ | `admin` / `admin` |
| **Grafana** dashboard "Shop — order and delivery coordination" + alerts | https://grafana.shop.localhost/ | `admin` / `admin` |
| Prometheus (targets, queries, alerts) | http://localhost:9090/ | none (local only) |
| RabbitMQ management (queues, DLQs) | http://localhost:15673/ (15672 on a server) | `shop` / `shop_secret` |
| Traefik dashboard (routers, replicas, health) | http://localhost:8080/ | none (local only) |
| API contracts | `api/openapi/*.yaml`, `api/asyncapi.yaml` | |

Passwords are the defaults of `.env` (a server deployed with `scripts/deploy.sh` has random ones, in its `.env`).
The certificate is self-signed: accept the browser warning once for `shop.localhost`, then for
`auth.shop.localhost` when you click "Log in", and for `grafana.shop.localhost`.

**Test accounts** (password = username; self-registration creates customers):

| Role | Accounts | Can |
|---|---|---|
| customer | `customer1` … `customer12` | order, follow and cancel their own orders, see their payments |
| staff | `staff1` … `staff3` | see all orders, accept, reject (reason), mark ready |
| courier | `courier1` … `courier4` | see their deliveries, start, end, report a problem |
| admin | `admin1` | see all orders, cancel up to ASSIGNED, list couriers, manage the catalog (API) |

Use one browser window per role (a normal window and a private window, or two browsers).

## 3. Demonstration scenario

Before starting, open side by side: the shop as `customer1`, the shop as `staff1` (private window), Grafana, and a
terminal following the business logs:
```powershell
docker compose logs -f --no-log-prefix order-service payment-service delivery-service catalog-service notification-service
```

### 3.1 Complete journey (J1): order → payment → acceptance → assignment → delivery

| Step | Action | What happens and where to see it |
|---|---|---|
| 1 | `customer1`: Catalog → add an item → address → **Place order** | 201 in a few ms: stock reserved synchronously by the catalog, order `PENDING_PAYMENT`. Log `"msg":"Order created"` (order-service) |
| 2 | (nothing to do) | Within a second the order becomes **PAID**: payment-service consumed `OrderCreated`, charged the simulator (`"msg":"Charge finished","status":"SUCCEEDED","attempts":1`), published `PaymentSucceeded`; order-service logs `"Transition applied","from":"PENDING_PAYMENT","to":"PAID"`. The customer's page shows it without reloading |
| 3 | `staff1`: Orders → the order → **Accept**, then **Ready for pickup** | `ACCEPTED`, then `READY_FOR_PICKUP` → `OrderReady` → delivery-service assigns a FREE courier at once (`"Courier assigned"`) → order **ASSIGNED**. History shows `CourierAssigned` |
| 4 | `customer1`: try **Cancel** | No button any more: from ASSIGNED a customer cannot cancel (API answer: `409 ORDER_ALREADY_ASSIGNED`, rule R3) |
| 5 | Log in as the assigned courier (the order goes to `courier1` first when all are free) → My deliveries → **Start**, then **Delivered** | `IN_DELIVERY` then **DELIVERED**; the courier becomes FREE again |
| 6 | `customer1`: open the order | Full history: PENDING_PAYMENT → PAID → ACCEPTED → READY_FOR_PICKUP → ASSIGNED → IN_DELIVERY → DELIVERED, with the payment |

Simulated e-mails/SMS sent along the way:
```powershell
docker compose logs --no-log-prefix notification-service | Select-String '"notification":true'
```
Grafana at the same time: *Order transitions per second* (one bar per state), *Payments*, *Couriers free and orders
waiting*, *Notifications sent*.

### 3.2 Cancellation with compensation (J2) and rejection (J3)

- `customer1` orders, waits until PAID, then **Cancel** (reason optional) → `CANCELLED`. Asynchronously: catalog
  releases the stock (`"Stock released"`), payment refunds (`"Refund succeeded"`, then `PaymentRefunded`), the order
  history gets a `PaymentRefunded` line, and the *Payments* block of the order shows `CHARGE SUCCEEDED` +
  `REFUND SUCCEEDED`. A captured payment is never undone: it is compensated (rule R4). Grafana: *Compensations*.
- `staff1` **Reject** on a PAID order (reason required, 3 characters minimum) → `CANCELLED`, reason `STAFF_REJECTED`,
  same refund and stock release.
- `admin1` can cancel an **ASSIGNED** order (the courier is released at once and takes the next waiting order);
  nobody can cancel an order **IN_DELIVERY** (`409 ORDER_IN_DELIVERY`).

### 3.3 Courier shortage

Mark ready 5 or more orders (4 couriers): the first 4 are ASSIGNED, the others stay READY_FOR_PICKUP and wait.
Grafana *Couriers free and orders waiting* shows them; as soon as a courier ends a delivery, the oldest waiting
order is assigned automatically.

### 3.4 Access control (security)

The interface only hides buttons; every service checks the token and the role. To show the denials, open a shell
with curl and jq that reaches the shop like the server would (on the VPS, run the same commands directly):
```powershell
docker run --rm -it --network container:shop-traefik-1 -v ${PWD}:/repo -w /repo alpine:3.20 sh -c "apk add -q bash curl jq && bash"
```
then in that shell:
```bash
API=https://shop.localhost
token() { curl -sk https://auth.shop.localhost/realms/shop/protocol/openid-connect/token \
  -d grant_type=password -d client_id=shop-cli -d username=$1 -d password=$1 | jq -r .access_token; }
ORDER=$(curl -sk "$API/api/v1/orders?size=1" -H "Authorization: Bearer $(token customer1)" | jq -r '.items[0].orderId')
curl -sk -o /dev/null -w '%{http_code}\n' -X POST "$API/api/v1/orders/$ORDER/accept" -H "Authorization: Bearer $(token courier1)"  # 403 wrong role
curl -sk -o /dev/null -w '%{http_code}\n' "$API/api/v1/orders/$ORDER" -H "Authorization: Bearer $(token customer2)"                # 404 other customer's order
curl -sk -o /dev/null -w '%{http_code}\n' "$API/api/v1/orders/$ORDER"                                                              # 401 no token
curl -sk -o /dev/null -w '%{http_code}\n' "$API/api/v1/orders/$ORDER" -H "Authorization: Bearer $(token customer1)x"              # 401 tampered token
curl -sk -o /dev/null -w '%{http_code}\n' -X POST "$API/internal/v1/stock/reservations"                                           # 404 internal path not routed
curl -sk -X POST "$API/api/v1/items" -H "Authorization: Bearer $(token staff1)" -H 'content-type: application/json' \
  -d '{"name":"Test","category":"TSHIRT","priceCents":100,"variants":[{"variantId":"DEMO-TEST-M","size":"M","colour":"black","stock":1}]}' | jq   # 403 FORBIDDEN body
```
The request body is validated before the role check, so a malformed request gets `400` whatever the caller's role;
a well-formed one from a wrong role gets `403`. Each denial is logged with its correlation id (`"msg":"Access denied (role)"` with the user, its role and the
allowed roles; `"msg":"Token rejected"` with the reason). Full automated suite: `tests/experiments/exp4-rbac`.

### 3.5 A failure, then recovery

| Failure | Command | What to show |
|---|---|---|
| **Payment service down** | `docker compose stop payment-service`, place 2–3 orders, wait 30 s, then `docker compose start payment-service` | Orders are still created (201, PENDING_PAYMENT): the shop keeps working. RabbitMQ → Queues → `payment.events`: the messages wait (*Ready* > 0); Grafana *Queue depth* and the **ServiceDown** alert (Prometheus → Alerts, Grafana → Alerting). After the restart the queue empties and every order becomes PAID, without double charge |
| **Payment provider outage** | `$env:SIM_OUTAGE="true"; docker compose up -d payment-simulator`, place an order; then `$env:SIM_OUTAGE="false"; docker compose up -d payment-simulator` | 3 attempts with backoff (1 s, 2 s), then `PaymentFailed`: the order becomes CANCELLED with reason `PAYMENT_FAILED`, the stock is released; payments show `attempts: 3` (journey J4) |
| **A replica crashes** | `docker exec shop-order-service-1 kill 1` | The other replica keeps serving (Traefik removes the dead one from the pool, a failed GET is retried on the other one); Docker restarts the process: `docker compose ps` shows it healthy again in about 6 s. Grafana *Healthy replicas* dips then recovers |
| **Lost broker connection** | `docker compose restart rabbitmq` | Services log `"AMQP channel lost, exiting so that Docker restarts the service"`, are restarted and reconnect; messages were durable, nothing is lost |

### 3.6 Load balancing and scaling

- Grafana *order-service requests per replica*: the two lines follow each other (Traefik round robin).
- `docker compose up -d --no-recreate --scale order-service=3`: a third line appears within 15 s, without restarting
  Traefik; `--scale order-service=2` removes it. Traefik dashboard → HTTP → Services → `order@docker` lists the
  servers and their health.
- Measured load tests (k6, targets of §1.4 of the architecture document): `tests/experiments/exp2-load`.

### 3.7 Concurrency and idempotency

- Two people act at the same time on a PAID order (customer **Cancel**, staff **Accept**): exactly one wins, the
  other gets `409` with the reason (optimistic concurrency, ADR-03). Measured over 200 rounds with the invariant
  checks by `tests/experiments/exp1-concurrency`.
- A repeated `POST /api/v1/orders` with the same `Idempotency-Key` returns the same order and reserves nothing more
  (the SPA keeps the key until the order is created, so a retry after a network error is safe).

## 4. Logs

Every service writes one JSON line per event on stdout: `level` (30 info, 40 warning, 50 error, 60 fatal), `time`,
`service`, `instance` (container id, distinguishes the replicas), `correlationId`, and the business fields.

```powershell
docker compose logs -f order-service                                      # one service, all replicas, live
docker compose logs --since 10m --no-log-prefix payment-service           # recent lines only
docker compose logs --no-log-prefix | Select-String '"orderId":"<id>"'    # the whole life of one order, every service
docker compose logs --no-log-prefix | Select-String '"correlationId":"<id>"'   # one request and its consequences
docker compose logs --no-log-prefix | Select-String '"level":(50|60)'     # errors only
docker compose logs traefik --tail 20                                     # access log (method, path, status, duration, backend)
```
The correlation id is returned in the `X-Correlation-Id` response header and shown in the SPA's error messages; it
follows a request into the events it causes (e.g. the order creation, then its payment). A later user action (the
staff's acceptance) starts its own correlation id, so the `orderId` is the way to see a whole order.

Real lines (order-service, payment-service, delivery-service, notification-service):
```text
{"level":30,"service":"order-service","instance":"359359122b0f","correlationId":"d22dfe97-…","orderId":"4a643185-…","totalCents":1190,"msg":"Order created"}
{"level":30,"service":"payment-service","correlationId":"d22dfe97-…","orderId":"4a643185-…","eventType":"OrderCreated","status":"SUCCEEDED","attempts":1,"msg":"Charge finished"}
{"level":30,"service":"order-service","instance":"53a27ee84a73","correlationId":"d22dfe97-…","orderId":"4a643185-…","eventType":"PaymentSucceeded","from":"PENDING_PAYMENT","to":"PAID","msg":"Transition applied"}
{"level":30,"service":"delivery-service","correlationId":"04cfe377-…","orderId":"4a643185-…","deliveryId":"e172ac07-…","courierId":"5a1f0c2d-…","msg":"Courier assigned"}
{"level":30,"service":"notification-service","notification":true,"channel":"sms","recipientRole":"courier","orderId":"4a643185-…","eventType":"CourierAssigned","msg":"Notification sent"}
{"level":30,"service":"order-service","userId":"5a1f0c2d-…","role":"courier","allowed":["customer","admin"],"msg":"Access denied (role)"}
{"level":30,"service":"order-service","reason":"signature verification failed","msg":"Token rejected"}
```

| Message | Service | Meaning |
|---|---|---|
| `Order created` | order | order stored with its `OrderCreated` event (outbox) |
| `Transition applied` (`from`, `to`, `eventType`) | order | an event changed the order state |
| `stale_event: …` | order | late or repeated event ignored (e.g. `CourierAssigned` on a CANCELLED order) |
| `Charge finished` / `Refund succeeded` | payment | provider result, with `attempts` |
| `Courier assigned` / `No free courier: the order waits for one` | delivery | assignment / waiting list |
| `Delivery transition applied` | delivery | courier start, end, problem |
| `Stock released` | catalog | reservation of a cancelled order released (once) |
| `Notification sent` (`"notification":true`) | notification | simulated e-mail or SMS |
| `Duplicate event ignored` | all consumers | repeated message, no effect (dedup by eventId) |
| `Event failed, retried in 5 s` / `Event failed 3 times, moved to the DLQ` | all consumers | retry queue / dead-letter queue |
| `Access denied (role)` / `Token rejected` | services with an API | 403 / 401, with the reason |
| `AMQP … lost, exiting so that Docker restarts the service` | all | broker lost: restart and reconnect |

## 5. Metrics, dashboard and alerts

Grafana → Dashboards → **Shop → Shop — order and delivery coordination** (refresh 10 s):

| Row | Panels |
|---|---|
| Overview | healthy replicas per service, orders created (1 h), compensations (refunds), dead-lettered messages, orders waiting for a courier |
| Load and latency | requests/s per service, **order-service requests per replica** (load balancing), **p95 latency** of order creation, status read and transitions against the targets (500 / 200 / 300 ms), **p95 state propagation delay** (target 2 s), HTTP errors per status code (401/403 = denials), Traefik requests per service |
| Workflow | transitions per target state, cancellations by reason, stale events, refunds, payments by type and status, couriers free / orders waiting, notifications |
| Messaging | queue depth per queue (including `.dlq`), messages consumed by outcome (processed, duplicate, retried, dead_lettered), events published by the outboxes, CPU per service |

Alerts (Grafana → Alerting → Alert rules, or Prometheus → Alerts): **ServiceDown** (no healthy replica),
**DeadLetterQueueNotEmpty**, **OrderCreationLatencyHigh**, **StatusQueryLatencyHigh**, **TransitionLatencyHigh**,
**PropagationDelayHigh**, **OrdersWaitingForCourier**.

Useful Prometheus queries (http://localhost:9090 → Graph):
```text
up                                                                   # every scraped target: 2 order + 2 delivery replicas, catalog, payment, notification, Traefik, RabbitMQ
sum by (to) (order_transitions_total)                                # transitions since start
sum by (reason) (orders_cancelled_total)                             # cancellations by reason
compensations_total                                                  # refunds
sum by (type) (stale_events_total)                                   # ignored late events
histogram_quantile(0.95, sum by (le) (rate(order_state_propagation_seconds_bucket[5m])))
sum by (queue) (rabbitmq_detailed_queue_messages)                    # queue depth
sum by (instance) (rate(http_request_duration_seconds_count{job="order-service"}[1m]))   # requests per replica
```
Raw metrics of one replica: `docker exec shop-order-service-1 wget -qO- http://127.0.0.1:3000/metrics`.

## 6. RabbitMQ

http://localhost:15673 → **Exchanges**: `shop.events` (topic, every event) and `shop.retry`. **Queues**: one per
consumer (`order.events`, `catalog.events`, `payment.events`, `delivery.events`, `notification.events`), each with
`.retry` (messages wait 5 s before a new attempt) and `.dlq` (after 3 failed attempts). Click a queue to see its
bindings (routing keys such as `order.created`) and its message rates. A message in a `.dlq` raises the
DeadLetterQueueNotEmpty alert; after fixing the cause, **Move messages** back to the queue (consumers drop duplicates).

## 7. Data

```powershell
docker compose exec postgres psql -U shop_admin -d shop
```
```sql
\dn                                                   -- one schema per service: orders, catalog, payment, delivery
SELECT state, count(*) FROM orders.orders GROUP BY 1;
SELECT state, "by", reason, at FROM orders.order_history WHERE order_id = '<id>' ORDER BY id;
SELECT type, status, attempts, amount_cents FROM payment.transactions WHERE order_id = '<id>';
SELECT id, name, status FROM delivery.couriers;
SELECT * FROM delivery.pending_assignments;           -- orders waiting for a courier
SELECT type, sent_at FROM orders.outbox ORDER BY created_at DESC LIMIT 5;   -- transactional outbox
```
Each service connects with its own role and cannot read the other schemas (ADR-02):
`docker compose exec postgres psql -U orders_svc -d shop -c "SELECT * FROM catalog.items"` →
*permission denied for schema catalog*. Invariants I1–I4 over the whole database (every line must show 0, and the
number of refunds equals the number of cancelled paid orders):
```powershell
Get-Content tests\experiments\exp1-concurrency\invariants.sql -Raw | docker compose exec -T postgres psql -U shop_admin -d shop -At -f -
```
Daily dumps: `docker compose exec pg-backup ls -l /backups`.

## 8. Evidence that it works

| Check | Command | Result obtained |
|---|---|---|
| Unit tests (state machine, JWT validation, HTTP conventions, notifications) | `npm test` in `libs/common`, `services/order-service`, `services/notification-service` | 43 passed |
| Type checks of every package and the SPA build | see README "Local checks" | no error |
| End-to-end on the running stack | `scripts/smoke-test.sh` (on Windows: in the curl/jq container of §3.4) | 28 / 28 |
| Access control | `tests/experiments/exp4-rbac/run.sh` | 10 / 10 denials with the expected code |
| Browser login (Authorization Code + PKCE) | log in from the SPA | token with roles, audience `shop-api` |
| CI | `.github/workflows/ci.yml` (checks, tests, compose validation, secret scan, images to GHCR) | runs on every push |
| Experiments 1, 2, 3, 5 (measurements for the report) | `tests/experiments/README.md` | to run on the VPS (load tests need more than the 2 GB of Docker Desktop) |

## 9. Troubleshooting

| Symptom | Fix |
|---|---|
| `no configuration file provided` | run the command from the `micro-service` folder, not elsewhere |
| Docker Desktop: *removing stale socket … userAnalyticsOtlpHttp.sock* | quit Docker Desktop, `wsl --shutdown`, rename `%LOCALAPPDATA%\Docker\run` (e.g. `run.old`), start Docker Desktop again |
| `port is already allocated` (15672, 9090…) | another project uses the port: set `RABBITMQ_UI_PORT` / `PROMETHEUS_PORT` in `.env` |
| "Log in" shows an error about Keycloak | open https://auth.shop.localhost/ once and accept the certificate |
| A service is unhealthy | `docker compose logs --tail 50 <service>`, then operations.md §5 |
| Start from scratch (demo dataset again) | `docker compose down -v` then `docker compose up -d --wait` (**deletes all data**) |
