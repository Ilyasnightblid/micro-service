# CLAUDE.md — project instructions

M2 microservices course, **Project 04 — Order and Delivery Coordination**. Usage context: a local clothing store
(one shop, its own couriers, home delivery in the city). Deliverables in **English** (code, docs, contracts).
Talk to the user in **French**. Each service and shared folder has its own `CLAUDE.md` with local rules: read it
before changing that folder.

## Sources of truth (in this order)
1. Brief: `docs/brief/project-04-brief.pdf` and `docs/brief/submission-instructions.txt`.
2. Architecture document **V2** (Google Doc, section "VERSION 2"):
   https://docs.google.com/document/d/1-mQ0hMNMapjXnIWv_8ueJxiOy1JejOffi07RtWTsrQI/edit
   Snapshot in the repo: `docs/architecture-v2.md` (read this one if the Google Doc is not reachable).
3. Contracts in `api/` (OpenAPI 3.1 per service, `api/asyncapi.yaml`) — code must match them.
4. Diagrams: `diagrams/architecture.drawio`.
If code and contract disagree, fix the code, or change the contract and the Google Doc in the same task and say so.

## Brief requirements (must stay true)
- ≥ 3 independently deployable business services (we have 5); DB/proxy/broker are not services.
- Mandatory constraints: long-running workflow where acceptance, cancellation and assignment can be near-simultaneous;
  a component may be unavailable, messages delayed or repeated; reads and transitions have different load/freshness;
  some actions cannot be undone (refund instead of cancel, no cancel after assignment).
- Real network exchanges, real persistence, containers, versioned deployment files, local/VM deployment (no paid cloud).
- Access control, health checks, automatic restart, observability of critical workflows, recovery behaviour.
- Repository: README entry point, example config without secrets, CI (checks, tests, build), scripted deployment,
  operations guide (clean start, logs/metrics, scale, stop vs destructive reset), update + rollback of one service.
- Experiments (scripts + data + results): concurrent transitions, load and 1 vs N replicas, failure of a workflow step,
  RBAC denials, update/rollback. Targets are in the Google Doc section 1.4.

## Working rules
- KISS: simplest thing that meets the brief, then iterate. No feature beyond the brief or the contracts.
- Every folder has a README.md describing its current state; update it in the same change as the code.
- **Never run Docker locally** (user's PC too weak). Static checks only: `tsc --noEmit`, `docker compose config -q`.
  Runtime tests run on the university server: always give the exact commands.
- No paid services. Pin exact versions (images and npm).
- Re-read your diff before committing: no regression, no side effect, no secret.
- Git: work on a branch (`architecture-v2`, then one branch per iteration), small commits, imperative English messages.
  The working tree may be a Windows checkout (CRLF); commit LF only. Never commit files whose only change is
  line endings. After editing the Google Doc, regenerate `docs/architecture-v2.md` in the same task.

## Frozen architecture (V2)
| Concern | Choice |
|---|---|
| Entry point | Traefik v3.7 (labels in `docker-compose.yml`, Docker provider): routing, round-robin, health checks, rate limiting, TLS |
| Identity | Keycloak (self-hosted, realm export versioned); OIDC Auth Code + PKCE; RS256 JWT; test client `shop-cli` |
| AuthZ | Each service validates the JWT (JWKS, iss, aud, exp) + role + ownership (Traefik OSS does not validate JWTs) |
| Coordination | Event choreography; **order-service is the only owner of the order state** (ADR-01) |
| Services | order, catalog, payment, delivery, notification (+ payment-simulator, not a business service) |
| Stack | Node 24 LTS, TypeScript (ESM), Fastify 5, `pg` + node-pg-migrate (explicit SQL) |
| Data | 1 PostgreSQL 16, one schema + one login role per service, no cross-schema access (ADR-02) |
| Messaging | RabbitMQ 4, topic exchange `shop.events`, one queue per consumer, retry queue + DLQ, outbox, dedup by `eventId` |
| Observability | Prometheus + Grafana; JSON logs with `correlationId`, read with `docker compose logs` |
| Restart | `restart: unless-stopped` + autoheal (Docker does not restart unhealthy containers) |
| Front | Mini SPA (Vite + TS + oidc-client-ts), static files behind Traefik |
| CI/CD | GitHub Actions → GHCR → `scripts/deploy.sh` over SSH |
| Hosting | Docker Compose on the university server (private IP, VPN); sslip.io hostnames + mkcert CA; admin UIs via SSH tunnel |

## Domain rules
Order states: `PENDING_PAYMENT → PAID → ACCEPTED → READY_FOR_PICKUP → ASSIGNED → IN_DELIVERY → DELIVERED`,
plus final `CANCELLED` and `DELIVERY_FAILED`. Full transition table: Google Doc 1.3, `api/openapi/order.yaml`.
- Customer cancels up to `READY_FOR_PICKUP`; from `ASSIGNED` → `409 ORDER_ALREADY_ASSIGNED`; admin may cancel `ASSIGNED`;
  nobody cancels `IN_DELIVERY`. Staff rejection = `CANCELLED` (reason `STAFF_REJECTED`).
- A captured payment is never undone: cancellation after payment ⇒ refund (compensation, counted).
- Invariants checked by experiments: I1 one active assignment per order and per courier; I2 one final state, never left;
  I3 exactly one refund per cancelled paid order; I4 stock never negative, released exactly once.

## Data rules (all services)
- Each service: schema `<svc>`, role `<svc>_svc`, migrations in `services/<svc>-service/migrations/` (node-pg-migrate, SQL).
- Ids `uuid`, times `timestamptz` (UTC), money in integer cents + `currency`.
- State changes use optimistic concurrency: `UPDATE … WHERE id = $1 AND state = $2 AND version = $3`; 0 rows ⇒ 409.
- Producers: `outbox(event_id, type, routing_key, payload jsonb, created_at, sent_at)` written in the same transaction;
  relay publishes with publisher confirms, picks rows `FOR UPDATE SKIP LOCKED`.
- Consumers: `processed_events(event_id primary key, processed_at)` inserted in the same transaction as the effect.

## Messaging rules (`api/asyncapi.yaml`)
Envelope `{eventId, type, version, occurredAt, correlationId, orderId, payload}`; routing key = event in dot case
(`order.created`, `courier.assigned`…). Manual ack after commit, prefetch 10. On error: reject → `<queue>.retry` (5 s TTL)
→ back; after 3 attempts publish to `<queue>.dlq` and ack. No ordering assumption: apply only valid transitions,
ack and count stale events.

## HTTP conventions (`api/openapi/order.yaml` holds the common rules)
Port 3000; `GET /health/live`, `/health/ready`, `/metrics`; public routes `/api/v1/<resource>`, internal `/internal/v1/…`
(not routed by Traefik). Error body `{error:{code,message,correlationId,fields?}}`. 401 no/bad token, 403 wrong role,
404 outside scope. Pagination `page`/`size` (≤100) → `{items,page,size,totalItems}`. `Idempotency-Key` on order
creation. `X-Correlation-Id` reused if valid (≤64 chars, `[\w.-]`), else generated; echoed and logged as `correlationId`.

## Commands
```bash
(cd libs/common && npm install && npm run build && npm test)   # build the shared library first
cd services/<svc> && npm install && npx tsc --noEmit && npm test --if-present   # local static check + unit tests
(cd web && npm install && npm run build)                        # SPA type check + build
docker compose config -q                                        # validate compose (no daemon needed)
scripts/deploy.sh --build && scripts/smoke-test.sh              # on the server only (docs/operations.md)
```
Shared code (JWT, HTTP conventions, metrics, RabbitMQ outbox/consumer) lives in `libs/common`: services must not
depend on `amqplib` or `prom-client` directly. Role checks use `requireRole` with the contract's `x-roles`.

## Roadmap
1. ✅ Skeleton: Traefik + 5 services, health checks, restart, round-robin, correlation id
2. ✅ PostgreSQL (`infra/postgres`: schemas + roles) + order-service state machine and HTTP API
3. ✅ RabbitMQ + outbox/consumers + business logic of payment, catalog, delivery, notification + payment-simulator
4. ✅ Keycloak + `libs/common` (JWT, roles, ownership)
5. ✅ Prometheus/Grafana + business metrics + autoheal
6. ✅ Demo SPA (`web/`)
7. ✅ CI → GHCR, TLS + sslip.io, deploy script, update/rollback, k6 experiments (`tests/experiments/`)
Next: run the stack and the experiments on the server, write the validation report, update the Google Doc
(document V3: differences listed in `docs/operations.md` and the service READMEs).
