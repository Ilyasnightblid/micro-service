# Urban Clothing Store — Order & Delivery Coordination
> Microservices course, Project 04: distributed workflows, cancellations and state consistency.

A local clothing store sells online and delivers in its city with its own couriers. Customers order and pay online,
staff accept and prepare the orders, a courier is assigned automatically and delivers. The platform coordinates order,
stock, payment and delivery across independently deployable services, and stays consistent when steps race, fail or
are repeated. Architecture document: `docs/architecture-v2.md` (snapshot of the Google Doc).

## Group members
| # | Role |
|:--|:--|
| 1 | Lead architect & order-service (state machine, compensations) |
| 2 | catalog-service (stock, reservations) |
| 3 | delivery-service (courier assignment, tracking) |
| 4 | payment-service (simulator, refunds) |
| 5 | Security & DevOps (Traefik, Keycloak, observability, CI, load tests) |

## Architecture
```mermaid
flowchart LR
    Client["Browser SPA / scripts"] -->|HTTPS| Traefik["Traefik v3<br/>TLS, routing, round robin,<br/>health checks, rate limit"]
    Traefik --> Keycloak["Keycloak<br/>(OIDC, RS256 JWT)"]
    Traefik --> Web["web (SPA)"]
    Traefik --> Order["order-service ×2"]
    Traefik --> Catalog["catalog-service"]
    Traefik --> Payment["payment-service"]
    Traefik --> Delivery["delivery-service ×2"]
    Order -->|reserve stock, 2 s| Catalog
    Payment -->|charge / refund| Sim["payment-simulator"]
    Order & Catalog & Payment & Delivery --> PG[("PostgreSQL 16<br/>1 schema + role per service")]
    Order & Payment & Delivery <-.->|outbox / events| MQ{{"RabbitMQ 4<br/>shop.events, retry, DLQ"}}
    Catalog & Notification["notification-service"] <-.- MQ
    Prom["Prometheus + Grafana"] -.->|scrape| Order & Catalog & Payment & Delivery & Notification & MQ & Traefik
```

| Concern | Choice |
|---|---|
| Entry point | Traefik v3: TLS, routing, round robin over replicas (Docker provider), health checks, rate limit on order creation, retry on reads |
| Identity and access | Keycloak (OIDC, Authorization Code + PKCE); every service validates the JWT (JWKS, issuer, audience, expiry) and checks role and scope |
| Services | Node.js 24, TypeScript, Fastify 5; shared code in `libs/common` |
| Coordination | Event choreography; order-service is the only owner of the order state (ADR-01) |
| Data | PostgreSQL 16, one schema and one role per service (ADR-02); optimistic concurrency on transitions (ADR-03) |
| Messaging | RabbitMQ 4: topic exchange, one queue per consumer, retry queue, DLQ, transactional outbox, dedup by eventId (ADR-04) |
| Observability | Prometheus + Grafana (dashboard, alerts), JSON logs with `correlationId` |
| Recovery | `restart: unless-stopped`, autoheal for unhealthy containers, daily database dump |
| CI/CD | GitHub Actions → GHCR → `scripts/deploy.sh`; rolling update/rollback with `scripts/update.sh` |

## Repository
```text
services/<name>/          order, catalog, payment, delivery, notification services + payment-simulator
libs/common/              shared code: JWT auth, HTTP conventions, metrics, RabbitMQ (outbox, consumer, DLQ)
web/                      demo SPA (Vite + TypeScript + oidc-client-ts), served by nginx
api/                      contracts: OpenAPI 3.1 per service, AsyncAPI 3.0 for the events, curl examples
keycloak/                 realm export (roles, clients, 20 test users)
infra/                    PostgreSQL init, Traefik TLS, Prometheus (scrape, alerts), Grafana (dashboard), RabbitMQ
scripts/                  deploy, smoke test, rolling update, backup/restore, certificates
tests/experiments/        the five experiments (k6, Python), expected outcomes, results
docs/                     brief, architecture document V2, operations guide
diagrams/                 architecture diagrams (draw.io)
Dockerfile                shared image of the Node.js services
docker-compose.yml        full stack (+ docker-compose.letsencrypt.yml for a public VM)
```
Each folder has a README describing its content and status.

## Deployed instance (university network or VPN)
| What | Link |
|---|---|
| Shop (SPA + API) | https://shop.10-3-16-132.sslip.io/ |
| Keycloak | https://auth.shop.10-3-16-132.sslip.io/ |
| Grafana | https://grafana.shop.10-3-16-132.sslip.io/ |
| Prometheus, RabbitMQ, Traefik dashboard | http://localhost:9090, :15672, :8080 through `ssh -L 9090:127.0.0.1:9090 -L 15672:127.0.0.1:15672 -L 8080:127.0.0.1:8080 root@10.3.16.132` |

Server `10.3.16.132` (Debian 13, 2 vCPU, 4 GB), checkout `/opt/shop`, admin passwords in `/opt/shop/.env`.
Self-signed certificate: accept the browser warning once per name. Links, accounts and the demo: `docs/demo-guide.md`.

## Run
Prerequisites: a Linux host with Docker Engine 24+ (Compose v2.20+), git, curl, jq, openssl; 4 vCPU, 8 GB RAM.
```bash
cp .env.example .env && nano .env        # SHOP_HOSTNAME (e.g. shop.<ip>.sslip.io on a VM), passwords
scripts/deploy.sh --build                 # build, start, wait until healthy (about 2 minutes)
scripts/smoke-test.sh                     # end-to-end check
```
Then open `https://<SHOP_HOSTNAME>/` (test users: `customer1`, `staff1`, `courier1`, `admin1`, password = username)
and `https://grafana.<SHOP_HOSTNAME>/`. Operations (logs, metrics, scaling, stop vs reset, backups, update and
rollback): **`docs/operations.md`**. Demo (links, accounts, logs, what to show): **`docs/demo-guide.md`**. Experiments: `tests/experiments/README.md`. Differences from the V2 document: `docs/implementation-notes.md`. University server: `docs/operations.md` §2. API examples: `api/README.md`.

Local checks without Docker (as in CI):
```bash
(cd libs/common && npm ci && npm run build && npm test)
for s in services/*/; do (cd "$s" && npm ci && npx tsc --noEmit && npm test --if-present); done
(cd web && npm ci && npm run build)
docker compose config -q
```

## Status
All seven iterations of the roadmap are implemented: services and contracts, PostgreSQL and RabbitMQ workflow,
Keycloak authentication and role checks, observability and automatic recovery, demo SPA, TLS, CI, scripted deployment,
rolling update and the experiment scripts. Verified: type checks, unit tests (state machine, JWT validation,
HTTP conventions, notifications), the full stack in Docker (all containers healthy, `scripts/smoke-test.sh` 28/28,
browser login through Keycloak with PKCE, experiment 4 RBAC 10/10, automatic recovery after lost broker connections).
Deployed on the university server (2026-12-03): smoke test 28/28, experiment 3 (failures, incl. broker down: 0 % failed
requests since the services reconnect in the background) run with
results in `tests/experiments/exp3-failure/README.md`. Still to run there: experiments 1, 2 and 5.
