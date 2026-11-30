# Urban Online Clothing Store — Order & Delivery Coordination
> Microservices course, Project 04: distributed workflows, cancellations and state consistency.

Local boutiques sell garments online; staff prepare orders, local couriers deliver within 2 hours.
The platform coordinates order, stock, payment and delivery across independently deployable services.

## Group members
| # | Role |
|:--|:--|
| 1 | Lead architect & order-service (state machine, saga, compensations) |
| 2 | catalog-service (stock, reservations) |
| 3 | delivery-service (courier assignment, tracking) |
| 4 | payment-service (simulator, refunds) |
| 5 | Security & DevOps (Traefik, Keycloak, observability, CI, load tests) |

## Architecture (target)
```mermaid
flowchart LR
    Client["Web SPA / scripts"] -->|HTTPS| Traefik["Traefik v3 (entry point)"]
    Client -->|OIDC login| Traefik
    Traefik --> Keycloak["Keycloak (IAM)"]
    Traefik --> Order["order-service ×2"]
    Traefik --> Catalog["catalog-service"]
    Traefik --> Payment["payment-service"]
    Traefik --> Delivery["delivery-service"]
    Order -->|reserve stock, sync| Catalog
    Order & Catalog & Payment & Delivery --> PG[("PostgreSQL 16<br/>1 schema per service")]
    Order & Payment & Delivery <-.->|events| MQ{{"RabbitMQ 4"}}
    Catalog & Notification["notification-service"] <-.- MQ
```

| Concern | Choice |
|---|---|
| Entry point / LB | Traefik v3: routing, round-robin, health checks; replicas found through the Docker provider |
| Identity | Keycloak (OIDC), JWT validated in each service |
| Services | Node.js 24 · TypeScript · Fastify |
| Data | PostgreSQL 16, one schema + role per service |
| Messaging | RabbitMQ 4.x (topic exchange, DLQ, idempotent consumers) |
| Observability | Prometheus + Grafana, JSON logs with `correlationId` |
| Deployment | Docker Compose on the university server |

## Repository
```text
services/<name>-service/   one folder per business service (src, migrations, package.json, README)
services/payment-simulator simulated payment provider (not a business service)
libs/common/               shared code: HTTP conventions, PostgreSQL, outbox relay, RabbitMQ consumer
api/                       API and message contracts (OpenAPI 3.1, AsyncAPI 3.0): the reference
diagrams/                  architecture diagrams (draw.io)
infra/postgres/            PostgreSQL init: one schema + one login role per service
scripts/                   smoke-test.sh: end-to-end check of the running stack
docs/                      project brief, submission instructions, architecture document V2 (snapshot)
CLAUDE.md                  instructions for Claude Code (root + one per service)
Dockerfile                 shared image for all Node.js services
docker-compose.yml         full stack
```
Each folder has its own README describing its responsibility and current status.

## Status
- **Iteration 1 — skeleton** (done): Traefik, 5 services, health checks, automatic restart, round-robin, correlation id.
- **Iteration 2 — PostgreSQL + order-service** (done): one schema and role per service, order state machine and HTTP API.
- **Iteration 3 — messaging and business logic** (done, to verify on the server): RabbitMQ 4 (topic exchange
  `shop.events`, one queue per consumer, retry queue 5 s, DLQ after 3 attempts), transactional outbox + relay in every
  producer, dedup by `eventId`; catalog (items, reservations, release), payment (charge, refund, simulator),
  delivery (automatic assignment, courier actions), notification (log line per event). The whole workflow J1–J6 runs.
- Next: Keycloak (iteration 4; until then `DEV_AUTH=true` trusts `X-Dev-User`/`X-Dev-Role` headers), Prometheus/Grafana,
  SPA, CI and deployment script.

## Run (on the server)
Prerequisites: Docker Engine 24+ with Compose v2.
```bash
cp .env.example .env              # replace every change-me password; DEV_AUTH=true for the demo (until Keycloak)
docker compose up -d --build
docker compose ps                 # every service "healthy" after ~30 s
sh scripts/smoke-test.sh          # J1 order -> delivered, J2 cancel -> refund + stock released: "ALL CHECKS PASSED"
```
Manual checks:
```bash
curl -i localhost:8000/api/v1/items                # 200, public catalog + X-Correlation-Id + X-Instance
curl -i localhost:8000/api/v1/orders               # 401 UNAUTHORIZED
curl -i localhost:8000/api/v1/unknown              # 404 from Traefik
curl -i localhost:8000/internal/v1/stock/reservations   # 404: internal routes are not exposed
docker compose logs -f notification-service | grep '"notification":true'      # simulated e-mails/SMS
ssh -L 15672:localhost:15672 root@<server>        # then http://localhost:15672: queues, retry queues, DLQs
```
Load balancing and automatic restart:
```bash
docker compose up -d --scale order-service=2 --scale delivery-service=2
for i in $(seq 6); do curl -si localhost:8000/api/v1/orders | grep -i x-instance; done   # alternates
docker compose exec order-service kill 1          # process stops → restarted by Docker
docker compose ps order-service
curl -s localhost:8080/api/http/services/order@docker   # Traefik's view: serverStatus of each replica
```
Failure injection (payment provider): set `FAILURE_RATE=1` (or `OUTAGE=true`) in `.env`, then
`docker compose up -d payment-simulator`: new orders end `CANCELLED` (`PAYMENT_FAILED`) and their stock is released.

Stop: `docker compose down` (keeps data) · reset: `docker compose down -v` (destroys volumes).
