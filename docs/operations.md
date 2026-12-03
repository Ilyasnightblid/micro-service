# Deployment and operations guide

Everything runs with Docker Compose on one Linux host (VM or VPS). Commands are run from the repository root.

## 1. Prerequisites and resources

| | |
|---|---|
| Host | Linux, 4 vCPU, 8 GB RAM, 20 GB disk (about 5 GB of images) |
| Software | Docker Engine 24+ with Compose v2.20+, git, curl, jq, openssl (mkcert optional) |
| Ports | 80 (redirected to HTTPS) and 443, open to the users. Everything else stays on 127.0.0.1 |
| Names | `<SHOP_HOSTNAME>`, `auth.<SHOP_HOSTNAME>`, `grafana.<SHOP_HOSTNAME>` must resolve to the host |

Hostnames: on the host itself `SHOP_HOSTNAME=shop.localhost` works without DNS. On a VPS use its public IP with
[sslip.io](https://sslip.io), e.g. `SHOP_HOSTNAME=shop.203-0-113-10.sslip.io` (every sub-domain resolves to
203.0.113.10). On a private VM reached through a VPN, sslip.io with the private IP works the same way.

TLS: `scripts/certs.sh` creates a certificate for the three names (mkcert if installed, otherwise self-signed: browsers
warn once per name, scripts use `curl -k`). On a VPS with a public IP, set `ACME_EMAIL` in `.env` to get Let's Encrypt
certificates instead (`docker-compose.letsencrypt.yml`, added by the scripts).

## 2. Start from a clean environment

```bash
git clone https://github.com/Ilyasnightblid/micro-service.git shop && cd shop
git checkout v1.0.0                       # the version to deploy (tag), or a branch
cp .env.example .env                      # optional: deploy.sh creates it with random passwords
nano .env                                 # SHOP_HOSTNAME, and ACME_EMAIL on a public VPS
scripts/deploy.sh --build                 # build the images here (or: scripts/deploy.sh v1.0.0 to pull them from GHCR)
scripts/smoke-test.sh                     # end-to-end check: J1, J2, access denials, observability
```
`deploy.sh` creates `.env` with random passwords if it is missing, creates the certificate, builds or pulls the images,
starts everything and waits until every container is healthy (first start about 2 minutes: Keycloak imports the
realm, each service applies its migrations, the catalog loads the demo dataset). From another machine:
`scripts/deploy.sh v1.0.0 --ssh user@host:/path/to/shop`.

Data initialisation is automatic at the first start: `infra/postgres/init.sh` creates the schemas and roles, the
services' migrations create the tables and the demo data (2,005 variants, 4 couriers), Keycloak imports the realm.

### University server (10.3.16.132, reached on the university network or VPN)
From a computer whose SSH key is authorised on the server:
```bash
ssh root@10.3.16.132
git clone https://github.com/Ilyasnightblid/micro-service.git /opt/shop && cd /opt/shop
bash scripts/server-bootstrap.sh                                  # once: Docker Engine + Compose, git, curl, jq, openssl
SHOP_HOSTNAME=shop.10-3-16-132.sslip.io bash scripts/deploy.sh --build    # ~10 min the first time (image builds)
bash scripts/smoke-test.sh                                        # must end with "28 passed, 0 failed"
```
Then open https://shop.10-3-16-132.sslip.io/ (Grafana: https://grafana.shop.10-3-16-132.sslip.io/) from a machine on
the university network, and accept the self-signed certificate warnings (shop, auth., grafana.). Passwords are in
`/opt/shop/.env`. Requirements: the server reaches the Internet (Debian/Ubuntu and Docker apt repositories, Docker Hub,
quay.io, npm registry) and ports 80/443 are open on its firewall; the client machines resolve `*.sslip.io` (public DNS).
Without public DNS, add `10.3.16.132 shop.10-3-16-132.sslip.io auth.shop.10-3-16-132.sslip.io grafana.shop.10-3-16-132.sslip.io`
to their hosts file. To update later: `cd /opt/shop && git pull && bash scripts/deploy.sh --build`.

The server (2 vCPU, 4 GB) reaches the Internet only through the university proxy (`http_proxy`/`https_proxy` in
`/root/.bashrc`, and in the Docker daemon's systemd drop-in for image pulls). `.sslip.io` must be in `no_proxy`,
otherwise `curl` sends the smoke test's requests to the proxy and they fail with status `000`. Pulling the GHCR images
(`scripts/deploy.sh` without `--build`) avoids building through the proxy. Keycloak's heap is capped at 512 MB
(`JAVA_OPTS_KC_HEAP`) so that the whole stack fits in 4 GB.

### Test accounts (password = username)
| Role | Users |
|---|---|
| customer | `customer1` … `customer12` (or self-registration) |
| staff | `staff1` … `staff3` |
| courier | `courier1` … `courier4` |
| admin | `admin1` |

### Demonstration workflow
In the browser (`https://<SHOP_HOSTNAME>/`): log in as `customer1`, add an item to the cart, place the order (it
becomes PAID within a second); in another browser session log in as `staff1`, accept the order and mark it ready
(a courier is assigned automatically); log in as the assigned courier (`courier1`…`4`, see the order history), start
and end the delivery. The customer's order list follows every step. The same with curl: `api/README.md`.

## 3. Ports and URLs

| URL / port | What | Access |
|---|---|---|
| `https://<SHOP_HOSTNAME>/` | demo SPA and `/api/v1/*` | public |
| `https://auth.<SHOP_HOSTNAME>/` | Keycloak (admin console: `KEYCLOAK_ADMIN` / `KEYCLOAK_ADMIN_PASSWORD`) | public |
| `https://grafana.<SHOP_HOSTNAME>/` | Grafana (`GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD`) | public, own login |
| `127.0.0.1:9090` | Prometheus | SSH tunnel |
| `127.0.0.1:15672` | RabbitMQ management (`RABBITMQ_USER` / `RABBITMQ_PASS`) | SSH tunnel |
| `127.0.0.1:8080` | Traefik dashboard | SSH tunnel |

SSH tunnel from your machine: `ssh -L 9090:127.0.0.1:9090 -L 15672:127.0.0.1:15672 -L 8080:127.0.0.1:8080 user@host`,
then open http://localhost:9090, http://localhost:15672, http://localhost:8080.

## 4. Logs, metrics and alerts

```bash
docker compose ps                                        # state and health of every container
docker compose logs -f order-service                     # JSON logs of one service (all replicas)
docker compose logs --no-log-prefix | grep '"correlationId":"<id>"'   # one request / workflow across every service
docker compose logs notification-service | grep '"notification":true' # simulated e-mails and SMS
```
Every response carries `X-Correlation-Id`; the same id is in the event envelopes, so one order can be followed from
the HTTP request to the last consumer. Errors shown by the SPA include it.

Grafana → dashboard **Shop — order and delivery coordination**: healthy replicas, request rate per service and per
order-service replica, p95 latencies against the targets, propagation delay, transitions, cancellations by reason,
refunds (compensations), stale events, queue depth and DLQs, consumer outcomes, CPU. Alerts (Grafana → Alerting, or
Prometheus → Alerts): `ServiceDown`, `DeadLetterQueueNotEmpty`, `OrderCreationLatencyHigh`, `StatusQueryLatencyHigh`,
`TransitionLatencyHigh`, `PropagationDelayHigh`, `OrdersWaitingForCourier`, `BrokerDisconnected` (rules in `infra/prometheus/alerts.yml`).

## 5. Diagnose an unavailable service

1. `docker compose ps`: a service `unhealthy` or `restarting`? `docker compose logs --tail 100 <service>` shows why
   (database or broker unreachable, migration error, `AMQP broker unreachable, retrying`).
2. Readiness from inside: `docker compose exec <service> wget -qO- http://127.0.0.1:3000/health/ready`
   (`not_ready` = database unreachable, or the broker for notification-service; the replica is out of the Traefik pool until it recovers).
3. Dependencies: `docker compose ps postgres rabbitmq keycloak`. When PostgreSQL stops, every stateful service becomes
   unready (ADR-02): restart PostgreSQL, the services recover on their own.
4. Traefik dashboard (tunnel, port 8080) → HTTP services: servers and their health.
5. Messages that failed 3 times are in `<queue>.dlq` (alert `DeadLetterQueueNotEmpty`). Fix the cause, then replay them:
   RabbitMQ UI → Queues → `<queue>.dlq` → *Move messages* to `<queue>` (consumers drop duplicates by eventId).

Automatic recovery: a process that exits is restarted by Docker (`restart: unless-stopped`); a container that stays
unhealthy (frozen process, lost dependency) is restarted by `autoheal`; a lost broker connection is retried in the
background while the API keeps answering (alert `BrokerDisconnected`); pending messages wait in durable queues,
unsent events in the outboxes, and both are processed once the broker is back.

## 6. Scale a service

```bash
docker compose up -d --no-recreate --scale order-service=3      # add a replica (Traefik and Prometheus find it)
docker compose up -d --no-recreate --scale order-service=2      # remove one
```
Replicated services: order-service (2 by default), delivery-service (2); every service supports several replicas
(outbox relays share the rows with `SKIP LOCKED`, consumers share their queue, migrations take an advisory lock).

## 7. Stop, restart, reset

| Command | Effect |
|---|---|
| `docker compose stop` / `docker compose start` | stop / restart every container, **data kept** |
| `docker compose down` then `scripts/deploy.sh` | remove the containers and networks, **data kept** (volumes) |
| `docker compose down -v` | **destructive**: deletes the volumes (orders, payments, users, metrics, backups). The next start recreates the demo dataset |

## 8. Backups and host loss

The `pg-backup` container writes a dump of every database (shop schemas, roles, Keycloak) once a day in the
`pg_backups` volume and keeps 7 days. Before an update: `scripts/backup.sh` (writes `backups/shop-<date>.sql.gz`).
Restore: `scripts/restore.sh <file>` (stops the services, replays the dump, starts them again).

Process failures are recovered automatically (section 5). Loss of the whole host is not tolerated: recovery means
installing a new host, deploying the same version (section 2) and restoring the latest dump copied off the host
(`docker compose cp pg-backup:/backups/<file> .`), with up to 24 hours of data lost (RPO 24 h).

## 9. Update and rollback of one service

```bash
scripts/backup.sh                                   # safety copy
scripts/update.sh order-service 1.1.0               # pull (or --build) and roll out the new version
scripts/update.sh order-service 1.0.0               # roll back the same way
```
`update.sh` starts new replicas next to the old ones, waits until they are healthy, then stops the old replicas one at
a time (SIGTERM: in-flight HTTP requests finish; unacknowledged messages go back to the queue and are processed by the
new replicas). If a new replica does not become healthy, it is removed and the old version keeps serving. The tag is
saved in `.env` (`ORDER_SERVICE_TAG`). Effects:
- **Downtime:** none (at least one healthy replica serves at any time; Traefik retries a failed GET on another replica).
- **In-flight work:** events wait in the queues and outboxes; nothing is lost.
- **API compatibility:** within `/api/v1` only additive changes (new optional fields, new endpoints), so clients of
  both versions keep working during the update.
- **Data migrations:** applied at start-up by the new version. They must be additive (new table, nullable column):
  the previous version ignores them, so the rollback needs no restore. A non-additive migration (dropped or renamed
  column) prevents a direct rollback: take a backup, update; to go back, stop the service, restore the backup
  (`scripts/restore.sh`, data written since the backup is lost), then deploy the previous tag.

A complete version change (all services) is `scripts/deploy.sh vX.Y.Z` (containers are recreated one service at a
time, with a short interruption per service).

## 10. Continuous integration and images

GitHub Actions (`.github/workflows/ci.yml`) runs on every push and pull request: type checks and unit tests of every
package, SPA build, compose validation, shell syntax, secret scan (gitleaks). On a push, the 7 images are pushed to
`ghcr.io/<owner>/micro-service/<image>` with the tags `sha-<commit>`, the branch name, `latest` (default branch) and
`X.Y.Z` for a `vX.Y.Z` git tag. Release: `git tag v1.0.0 && git push origin v1.0.0`, wait for CI, then
`scripts/deploy.sh v1.0.0` on the server (public packages, or `docker login ghcr.io` on the server first).
