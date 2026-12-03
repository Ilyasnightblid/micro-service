# exp3-failure — failure of a workflow step

Procedure to stop services, the payment provider or the broker while orders are being placed, and to check that the
workflow recovers without losing or duplicating anything. `run.sh` automates the five scenarios under load (k6) and
writes its measurements to `../results/exp3-run<N>-report.txt` (+ k6 summaries `exp3-run<N>.txt/.json`). Each
scenario can also be done by hand during a demonstration (section 3).

## 1. Prerequisites

- The stack runs and is healthy: `docker compose ps` (all `healthy` except `pg-backup`), `bash scripts/smoke-test.sh`
  ends with `28 passed, 0 failed`.
- On the server, as root, in the checkout: `ssh root@10.3.16.132`, `cd /opt/shop`.
- `.sslip.io` is in `no_proxy` (`/root/.bashrc`), otherwise k6 and curl go through the university proxy.
- Optional, to watch live: SSH tunnel from your PC
  (`ssh -L 9090:127.0.0.1:9090 -L 15672:127.0.0.1:15672 -L 8080:127.0.0.1:8080 root@10.3.16.132`), then
  RabbitMQ http://localhost:15672 → Queues, Grafana https://grafana.shop.10-3-16-132.sslip.io/ (dashboard *Shop*),
  Traefik http://localhost:8080 → HTTP services. In another terminal on the server:
  `docker compose logs -f --no-log-prefix order-service payment-service | grep -E 'Transition|Charge|AMQP'`.

## 2. Scripted run (about 15 minutes)

```bash
cd /opt/shop
bash tests/experiments/exp3-failure/run.sh          # the five scenarios, one after the other
bash tests/experiments/exp3-failure/run.sh 5        # or one scenario (1 to 5), or several: run.sh "1 5"
less tests/experiments/results/exp3-run5-report.txt # report of a scenario
```
Do not run anything else on the stack meanwhile (the reports count the orders created during each scenario). Every
scenario restores the normal state at its end. If the script is interrupted, restore by hand:
```bash
SIM_OUTAGE=false docker compose up -d --no-deps payment-simulator
docker compose start payment-service rabbitmq
for c in $(docker compose ps -q order-service); do kill -CONT "$(docker inspect -f '{{.State.Pid}}' "$c")"; done   # unfreeze (scenario 4)
docker compose ps                                             # wait until everything is healthy again
```

| # | Failure injected | Load | Pass criteria |
|---|---|---|---|
| 1 | `payment-service` stopped for 60 s | 5 orders/s + 25 reads/s, 3 min | orders still created (`PENDING_PAYMENT`), `OrderCreated` waits in `payment.events`, every order `PAID` within 60 s after the restart, no double charge |
| 2 | payment provider unavailable for 60 s (`SIM_OUTAGE=true`) | same, 2 min 30 | orders of the outage `CANCELLED / PAYMENT_FAILED` after 3 attempts, every stock reservation released |
| 3 | one `order-service` replica killed (`SIGKILL`) | same, 2 min | < 1 % failed requests (the other replica serves), healthy again < 30 s |
| 4 | one `order-service` replica frozen (`SIGSTOP`) | none | health check fails, autoheal restarts the container |
| 5 | `rabbitmq` stopped for 60 s | same, 3 min | no order lost or stuck: every order `PAID`, no double charge, outboxes drained after the restart |

## 3. Manual procedure (demonstration)

Place orders from the SPA (`customer1`) or with the curl helpers of `docs/demo-guide.md` §3.4 while doing:

| Scenario | Inject | Observe | Restore |
|---|---|---|---|
| Consumer down (payment) | `docker compose stop payment-service` | new orders stay `PENDING_PAYMENT`; RabbitMQ → `payment.events` *Ready* grows; Prometheus/Grafana alert **ServiceDown** | `docker compose start payment-service`: the queue empties in seconds, orders become `PAID` |
| Other consumer down | `docker compose stop notification-service` (or `delivery-service`: orders marked ready stay `READY_FOR_PICKUP`) | `notification.events` (or `delivery.events`) grows; the rest of the workflow continues | `docker compose start notification-service`: the backlog is consumed, duplicates ignored by `eventId` |
| Provider outage | `SIM_OUTAGE=true docker compose up -d --no-deps payment-simulator` | `"Charge finished","status":"FAILED","attempts":3`, order `CANCELLED / PAYMENT_FAILED`, `"Stock released"` | `SIM_OUTAGE=false docker compose up -d --no-deps payment-simulator` |
| Replica crash | `kill -KILL $(docker inspect -f '{{.State.Pid}}' shop-order-service-1)` | the shop keeps answering (other replica); `docker compose ps` shows it restarted | automatic (Docker restart policy) |
| Frozen replica | `kill -STOP $(docker inspect -f '{{.State.Pid}}' shop-order-service-1)` | after ~30 s `unhealthy`, Traefik removes it; `docker compose logs autoheal` shows the restart | automatic (autoheal) |
| Broker down | `docker compose stop rabbitmq` | the shop keeps answering: orders are created and stay `PENDING_PAYMENT`; services log `AMQP channel lost, reconnecting in the background`, then `AMQP broker unreachable, retrying in … s`; alert **BrokerDisconnected** (Prometheus → Alerts); unsent events stay in the outboxes (`SELECT count(*) FROM orders.outbox WHERE sent_at IS NULL`) | `docker compose start rabbitmq`: services reconnect within 10 s, outboxes drain, pending orders become `PAID` |
| No replica left | `docker compose stop order-service` | `/api/v1/orders…` answers **503** `no available server` (Traefik fallback router), the rest of the shop works | `docker compose start order-service` |

Kill the process from the host (as the script does), not with `docker kill`/`docker stop`: Docker treats those as a
manual stop and does not apply the restart policy.

Check afterwards that nothing was lost or duplicated (every line must show 0, `docs/demo-guide.md` §7):
```bash
docker compose exec -T postgres psql -U shop_admin -d shop -At -f - < tests/experiments/exp1-concurrency/invariants.sql
```

## 4. Results — 2026-12-03, university server

2 vCPU / 4 GB, k6 on the same host (load average 12–17 during the runs: the host is saturated, latencies are
pessimistic). Scenarios 1–4 and the first run of 5: commit `74dda96`; scenario 5 after the fix: commit `8ca37df`.
Raw files: `../results/exp3-run*` (`exp3-run5-before-fix*` = first run of scenario 5).

| # | Measured | Verdict |
|---|---|---|
| 1 | 93 messages waited in `payment.events`; backlog processed **11 s** after the restart; 930/930 orders `PAID`; 0 double charge | ✅ |
| 2 | 149 orders created during the outage `CANCELLED / PAYMENT_FAILED`; 0 reservation not released (206 `PAID` orders of the window were charged before the provider went down or after it was back) | ✅ |
| 3 | replica healthy again after **9 s**; **0.02 %** failed requests (1 / 3,646); p95 create 253 ms, p95 read 15 ms | ✅ |
| 4 | `unhealthy` after **35 s**, restarted by autoheal and healthy **54 s** after the freeze | ✅ |
| 5, before the fix | data consistent (439/439 `PAID`, 0 double charge), but every service exited and restarted in a loop (7 to 9 restarts each): **53.7 % failed requests** over the 3 minutes | ❌ API unavailable |
| 5, after the fix | **0 % failed requests** (0 / 5,445), p95 create 367 ms, p95 read 21 ms; 126 events waited in the outboxes; 930/930 orders `PAID`, 0 double charge; 0 container restart; `BrokerDisconnected` fired for the 5 services | ✅ |

After the scenarios, every invariant query of `exp1-concurrency/invariants.sql` returned 0.

**Finding 1, fixed (scenario 5).** In the first version, RabbitMQ was a single point of failure for the whole API: on
a lost connection every service exited on purpose to be restarted by Docker, could not connect at start-up, and
restarted in a loop for the whole outage, so even reads that need no broker failed. Fix (`libs/common/src/messaging.ts`):
the service keeps running and reconnects in the background (1 s doubling up to 10 s), then declares its topology
again and resumes consuming; readiness depends on the database only (notification-service, which only consumes,
still requires the broker); the metric `amqp_connected` and the alert `BrokerDisconnected` keep the outage visible.
The transactional outbox is what makes this safe: events written during the outage are published once the broker is back.

**Finding 2, fixed (scenario 5).** While no order-service replica was healthy, Traefik dropped the `orders-*` routers
and the requests to `/api/v1/orders…` fell through to the SPA router, which answered **404** (2,577 of the 2,897
failures). Fix: `infra/traefik/dynamic/api-fallback.yml`, a router for `/api/` with priority 2 (below every service,
above the SPA) and no server, so Traefik answers **503**. Checked by stopping both order-service replicas.

**Also fixed while testing.** The smoke test's "tampered token" check replaced the last character of the JWT, which
carries 4 padding bits: one time in four the decoded signature was unchanged and the token stayed valid (200). It now
changes the first character of the signature.
