# Software Architecture Document — Version 2

> **Snapshot** of the architecture document (section "VERSION 2" of the Google Doc). The Google Doc is the
> source while the team edits it: https://docs.google.com/document/d/1-mQ0hMNMapjXnIWv_8ueJxiOy1JejOffi07RtWTsrQI/edit
> Regenerate this file after every significant change. Diagrams: `diagrams/architecture.drawio`. Contracts: `api/`.

Project 04, Order and Delivery Coordination. Usage context: a local clothing store with home delivery. Group: Axel MARRIER, Antoine DESPRAIRIES, Salma ALLOUCH, Ilyas HASNAOUI, Unai CANTERO. Repository: https://github.com/Ilyasnightblid/micro-service/

## Changes from version 1

- **Gateway:** Kong Gateway and nginx are replaced by a single Traefik v3 entry point. Kong OSS is frozen at 3.9.1 and the JWKS-based JWT validation drawn in version 1 requires Kong Enterprise (ADR-05).
- **Monitoring:** SolarWinds (commercial) is replaced by Prometheus and Grafana (open source); logs are read with docker compose logs.
- **Identity provider:** ZITADEL Cloud is replaced by a self-hosted Keycloak, so the whole stack runs locally with free, open-source software and versioned test accounts.
- **ADR-01** now matches the sequence diagrams: event choreography with the Order Service as the single owner of the order state.
- **ADR-02** now matches the deployment: one PostgreSQL instance with one schema and one database role per service.
- **ADR-03:** Redis is removed; a unique constraint and conditional updates are enough.
- **Workflow:** a staff member explicitly accepts or rejects each paid order, as required by the brief. Courier assignment is automatic, so couriers no longer accept missions.
- **API:** order cancellation is POST /api/v1/orders/{id}/cancel everywhere.
- **Security:** staff and courier accounts are created by the admin; only customers can self-register.
- **Completeness:** sections 1.4, 3 and 4 are completed, the experiments use the targets of 1.4, and the document is fully in English. The contracts are in the repository (api/openapi/*.yaml, api/asyncapi.yaml) and all diagrams are in diagrams/architecture.drawio.

## 1. Context, scope and requirements

### 1.1 Usage context

A local clothing store with one shop sells online and delivers within its city with its own couriers (5 to 10 couriers, 3 to 5 staff members preparing orders). Customers order from a web app, pay online and follow their order until delivery. The process spans four business responsibilities: catalog and stock, order lifecycle, payment, and delivery logistics. Notifications are a fifth, technical responsibility.

What makes this context specific: an order has several lines (size and colour variants) with little stock per variant, so reservation conflicts are frequent during sales; demand is very uneven (seasonal sales, Black Friday); and a parcel that has left the shop cannot be recalled, so cancellation is refused once a courier is assigned.

### 1.2 Actors and permissions

- **Customer:** self-registers, browses the catalog, creates and pays for an order (simulated payment), tracks and cancels their own orders (cancellation only before courier assignment).
- **Staff member:** account created by the admin. Sees all orders, accepts or rejects a paid order, marks an accepted order as ready for pickup.
- **Courier:** account created by the admin. Sees only the deliveries assigned to them (pickup zone, destination), starts and ends a delivery, or reports a delivery problem.
- **Admin (store manager):** manages the catalog, stock and staff and courier accounts, sees all orders, can cancel any order before the delivery starts, and handles failed deliveries and dead-lettered messages.

### 1.3 Main user journeys and business rules

Delivered scope:

- **J1 Order and delivery:** the customer creates an order, stock is reserved, payment is simulated, the staff accepts and then marks the order ready, the Delivery Service assigns a free courier, and the courier starts and ends the delivery.
- **J2 Cancellation:** the customer cancels before assignment; stock is released and the payment refunded if it was captured.
- **J3 Rejection:** the staff rejects a paid order (for example a damaged item); the order is cancelled and refunded.
- **J4 Payment failure:** the provider stays unavailable after bounded retries; the order is cancelled and stock released.
- **J5 Tracking:** customers and staff query the order state and its history.
- **J6 Delivery problem:** the courier reports a problem; the order becomes DELIVERY_FAILED and the admin handles the return.

Possible extensions, not delivered: modifying an order after creation, customer support chat, estimated delivery time, live courier geolocation, autoscaling.

Business rules:

- **R1:** an order has exactly one current state, owned by the Order Service (state machine below).
- **R2:** an order has at most one active courier assignment, and a courier has at most one active delivery.
- **R3:** a customer can cancel an order only in PENDING_PAYMENT, PAID, ACCEPTED or READY_FOR_PICKUP. From ASSIGNED onwards the request is refused with 409 ORDER_ALREADY_ASSIGNED because the parcel may already be with the courier. The admin can still cancel an ASSIGNED order (the courier is released); nobody can cancel an order IN_DELIVERY.
- **R4:** a captured payment cannot be undone: a cancellation after payment triggers a refund (compensation), counted as a metric.
- **R5:** stock is reserved when the order is created and released on cancellation; stock never becomes negative.
- **R6:** every state-changing request and every message is idempotent (Idempotency-Key header, eventId deduplication).

Order state machine, owned by the Order Service. DELIVERED, CANCELLED and DELIVERY_FAILED are final: no request or event can leave them.

| From | To | Trigger | Who |
|---|---|---|---|
| PENDING_PAYMENT | PAID | PaymentSucceeded event | Payment Service |
| PENDING_PAYMENT | CANCELLED | PaymentFailed event or cancel request | Payment Service; customer, admin |
| PAID | ACCEPTED | POST /orders/{id}/accept | Staff |
| PAID | CANCELLED | POST /orders/{id}/reject or cancel request | Staff; customer, admin |
| ACCEPTED | READY_FOR_PICKUP | POST /orders/{id}/ready | Staff |
| ACCEPTED | CANCELLED | Cancel request | Customer, admin |
| READY_FOR_PICKUP | ASSIGNED | CourierAssigned event | Delivery Service |
| READY_FOR_PICKUP | CANCELLED | Cancel request | Customer, admin |
| ASSIGNED | IN_DELIVERY | DeliveryStarted event | Courier, through Delivery Service |
| ASSIGNED | CANCELLED | Cancel request | Admin only |
| IN_DELIVERY | DELIVERED | DeliveryCompleted event | Courier, through Delivery Service |
| IN_DELIVERY | DELIVERY_FAILED | DeliveryFailed event | Courier, through Delivery Service |

Invariants checked by the experiments:

- **I1:** at most one active assignment per order and per courier.
- **I2:** every order ends in exactly one final state, and no transition leaves a final state.
- **I3:** every CANCELLED order that had a captured payment has exactly one refund. If a charge succeeds after the order was cancelled, the Payment Service refunds it immediately.
- **I4:** stock quantities are never negative, and the stock reserved by a CANCELLED order is released exactly once.

### 1.4 Workload assumptions and measurable targets

Real-world assumptions for one shop in one city:

- **Data:** about 2,000 product variants and 5,000 customer accounts.
- **Normal load:** about 150 orders per day, 30 in the busiest hour, 50 concurrent browsing users.
- **Peak load (sales):** about 10 times normal, i.e. 300 orders in the busiest hour (under 0.1 order per second) and 500 concurrent users.
- **Reads dominate:** each order is polled about 20 times by its customer, so status queries are about 20 times more frequent than transitions.
- **Back office:** 3 to 5 staff members and 5 to 10 couriers connected at the same time.

Deployment resources: one Linux host (local machine or university VM, 4 vCPU, 8 GB RAM) running Docker Compose, no paid cloud. Loss of the whole host is not tolerated: recovery means redeploying and restoring the latest daily PostgreSQL dump (RPO 24 h, documented limitation). Process recovery is handled by automatic restarts (section 4).

Freshness: transitions are checked against the Order Service database, which is strongly consistent. Tracking reads the same database, but changes made by other services become visible after the propagation delay below; a lag of 2 seconds is acceptable for a customer following a parcel. Order-creation peaks are absorbed because POST /orders only reserves stock and returns 201 PENDING_PAYMENT, while payment runs asynchronously behind RabbitMQ. Status-query peaks are served by primary-key reads on order-service replicas; no cache is needed at these volumes.

Real needs are far below what one host can handle, so the demonstration targets are set higher in order to test the architecture:

| Indicator | Real-world target | Demo target (verified) | Experiment |
|---|---|---|---|
| Order-creation throughput | 0.1 order/s at peak | 20 orders/s for 3 min, error rate < 1% | Exp 2 |
| p95 latency of POST /orders | < 1 s | < 500 ms at 20 orders/s | Exp 2 |
| p95 latency of a status query | < 500 ms | < 200 ms at 100 req/s | Exp 2 |
| p95 transition latency (staff or courier action) | < 1 s | < 300 ms | Exp 2 |
| State propagation delay (event published to state visible) | < 10 s | p95 < 2 s | Exp 2, 3 |
| Blocked or inconsistent operations | 0 | 0 invariant violations over 200 concurrent rounds | Exp 1 |
| Recovery time after a service crash | < 5 min | healthy again < 30 s, backlog processed < 60 s | Exp 3 |
| Compensation count | counted | equal to the number of cancelled paid orders | Exp 1, 3 |
| Unauthorised access | 0 | 100% of forbidden requests rejected | Exp 4 |
| Failed requests during an update | off-peak window | < 1% during update and rollback | Exp 5 |

Mandatory constraints of the brief and where they are handled:

- **Long-running workflow, near-simultaneous acceptance, cancellation and assignment:** state machine with conditional updates (1.3, ADR-03), Diagram 4c, Experiment 1.
- **Unavailable component, delayed or repeated exchanges:** durable queues, bounded retries, dead-letter queues, idempotency and deduplication (3.2), Diagram 4b, Experiment 3.
- **Different load and freshness for reads and transitions:** targets above, replicas and rate limiting (section 4).
- **Actions that cannot be undone:** refunds instead of cancelling a payment, no cancellation after assignment (R3, R4).

## 2. Architecture views

### 2.1 System context

> Diagram 1: see page "1 System context" of `diagrams/architecture.drawio`.

Users reach the platform only through Traefik over HTTPS. They log in with Keycloak (OpenID Connect, Authorization Code flow with PKCE) and send the access token with each API call. The payment provider is an external system, simulated by a small container with a documented contract and configurable failures (latency, error rate, outage). E-mail and SMS sending is simulated inside the Notification Service, which only logs each message.

### 2.2 Service decomposition and data ownership

> Diagram 2: see page "2 Services" of `diagrams/architecture.drawio`.

Five independently deployable services; each is the only one allowed to read or write its own schema. Boundaries follow business responsibilities and their source of change: the catalog changes with the shop, payment with the provider, delivery with courier logistics.

| Service | Responsibility | Owns (schema) | Provides | Consumes |
|---|---|---|---|---|
| Catalog & Inventory | Items, variants, stock, reservations | catalog: items, stock, reservations, processed_events | REST /api/v1/items; internal POST /internal/v1/stock/reservations | OrderCancelled (release stock) |
| Order | Order lifecycle and state machine; single authority on order state | orders: orders, order_lines, order_history, outbox, processed_events | REST /api/v1/orders; Order* events | Catalog REST (reservation); Payment*, CourierAssigned, Delivery* events |
| Payment | Charges and refunds with the simulated provider | payment: transactions, outbox, processed_events | REST GET /api/v1/payments; Payment* events | OrderCreated, OrderCancelled |
| Delivery & Logistics | Couriers, availability, assignment, delivery progress | delivery: couriers, assignments, outbox, processed_events | REST /api/v1/deliveries, /api/v1/couriers; CourierAssigned, Delivery* events | OrderReady, OrderCancelled |
| Notification | E-mail/SMS alerts to customers and staff | none (stateless) | health and metrics only | all customer-facing events |

Shared storage: the four stateful services use one PostgreSQL 16 instance with one schema and one database role each. A role only has privileges on its own schema, so a cross-schema query fails. This saves memory on an 8 GB host; the cost is a shared point of failure and shared I/O (ADR-02). Keycloak uses its own database in the same instance.

Team alignment: each service has one owner in the group, and the fifth member owns the platform (Traefik, Keycloak, observability, CI). Owners: Catalog: TBD; Order: TBD; Payment and Notification: TBD; Delivery: TBD; Platform: TBD.

### 2.3 Deployment view

> Diagram 3: see page "3 Deployment" of `diagrams/architecture.drawio`.

Everything runs with Docker Compose on one host. Only Traefik publishes ports (443 for HTTPS, 80 redirected to 443). The API is served at https://shop.localhost and Keycloak at https://auth.shop.localhost. Networks:

- **edge:** Traefik and Keycloak.
- **backend (internal, no published port):** Traefik, the five services, RabbitMQ and the payment simulator.
- **data (internal):** PostgreSQL, reachable only from the four stateful services and Keycloak.
- **ops (internal):** Prometheus, Grafana and autoheal. Prometheus is also attached to the backend network to scrape the services, and Grafana is exposed through Traefik with its own login.

Instances: order-service runs 2 replicas because it receives most of the traffic, delivery-service 2 replicas to exercise concurrent assignment, and catalog, payment and notification 1 replica each. Replicas are added or removed with docker compose up -d --scale <service>=N, and Traefik discovers them through its Docker provider without a restart. Persistent volumes: pg_data, rabbitmq_data, grafana_data. Trust boundaries: Internet to Traefik (TLS, rate limiting), Traefik to services (each service validates the JWT), services to PostgreSQL (one role per schema).

Keycloak is started with a fixed public hostname, so tokens always carry the issuer https://auth.shop.localhost/realms/shop. Services check that issuer but download the signing keys (JWKS) over the internal network.

### 2.4 Interaction sequences

> Diagram 4a: see page "4a Nominal workflow" of `diagrams/architecture.drawio`.

Nominal workflow (Diagram 4a). The customer's POST /api/v1/orders, sent with an Idempotency-Key, reaches one order-service replica. The Order Service reserves stock synchronously (timeout 2 s), stores the order as PENDING_PAYMENT together with an OrderCreated event in its outbox in one transaction, and answers 201. The Payment Service consumes OrderCreated and charges the provider (timeout 5 s); the order becomes PAID on PaymentSucceeded. The staff member accepts the order (ACCEPTED) and later marks it ready (READY_FOR_PICKUP, event OrderReady). The Delivery Service assigns a free courier atomically and publishes CourierAssigned (ASSIGNED). The courier starts the delivery (IN_DELIVERY) and ends it (DELIVERED). The Notification Service sends an alert for each customer-facing event, and the customer follows the order with GET /api/v1/orders/{id}.

> Diagram 4b: see page "4b Payment failure" of `diagrams/architecture.drawio`.

Failure scenario 1, payment provider unavailable (Diagram 4b). The charge fails three times (5 s timeout, retries after 1 s and 2 s with the same idempotency key). The Payment Service records the transaction as FAILED and publishes PaymentFailed. The Order Service cancels the order with reason PAYMENT_FAILED and publishes OrderCancelled; the Catalog Service releases the stock. The customer sees CANCELLED and receives an alert. The catalog and order tracking stay available during the incident. If the Payment Service itself is down, OrderCreated waits in its durable queue and is processed after the restart (Experiment 3).

> Diagram 4c: see page "4c Late cancellation" of `diagrams/architecture.drawio`.

Failure scenario 2, late cancellation racing with courier assignment (Diagram 4c). OrderReady and the customer's cancellation arrive almost at the same time. If the cancellation commits first (conditional update on state READY_FOR_PICKUP), the order is CANCELLED; the CourierAssigned event that arrives later is ignored because CANCELLED is final, and the Delivery Service releases the courier when it consumes OrderCancelled. The payment is refunded and the stock released. If the assignment commits first, the order is ASSIGNED and the cancellation returns 409 ORDER_ALREADY_ASSIGNED; only the admin can still cancel.

## 3. API and message contracts

### 3.1 HTTP APIs

The machine-readable contracts are OpenAPI 3.1 files in the repository (api/openapi/<service>.yaml), one per service plus one for the payment simulator. Executable curl examples for the main workflow, the idempotent retry, the cancellation with refund and the access denials are in api/README.md. The following rules apply to every endpoint:

- **Protocol:** HTTPS from clients to Traefik, HTTP/JSON inside the backend network. Public paths start with /api/v1; internal paths start with /internal/v1 and are not routed by Traefik.
- **Authentication:** header Authorization: Bearer <access token> (RS256 JWT issued by Keycloak). A missing, expired or invalid token returns 401.
- **Authorisation:** the role comes from the realm_access.roles claim (customer, staff, courier, admin); a role not allowed on the endpoint returns 403. Scope: a customer only sees orders whose customerId equals the token's sub, and a courier only sees deliveries assigned to them. A resource outside the caller's scope returns 404 so that its existence is not revealed.
- **Versioning:** the major version is in the path. Within v1 only additive changes are allowed (new optional fields, new endpoints).
- **Idempotency:** POST /api/v1/orders requires an Idempotency-Key header (UUID). The same key with the same body within 24 h returns the original response; the same key with a different body returns 422 IDEMPOTENCY_KEY_REUSED. Transition endpoints are idempotent by state: repeating a transition already applied returns 200 with the current state.
- **Pagination:** list endpoints take page (from 0) and size (default 20, maximum 100) and return items, page, size and totalItems.
- **Errors:** every error body has the form {"error": {"code": "ORDER_ALREADY_ASSIGNED", "message": "...", "correlationId": "..."}}. Validation errors return 400 VALIDATION_ERROR with the list of invalid fields.
- **Correlation:** clients may send X-Correlation-Id; otherwise the first service generates one. It is returned in every response and propagated to all calls and messages.

| Endpoint | Service | Roles and scope | Success | Main errors |
|---|---|---|---|---|
| GET /api/v1/items?page&size&category | Catalog | public | 200 page of items with stock per variant | 400 |
| GET /api/v1/items/{itemId} | Catalog | public | 200 item | 404 |
| POST /api/v1/items, PATCH /api/v1/items/{itemId} | Catalog | admin | 201 / 200 | 400, 403, 409 SKU_EXISTS |
| POST /internal/v1/stock/reservations | Catalog | order-service only (backend network) | 201 reservation | 400, 409 OUT_OF_STOCK |
| POST /api/v1/orders | Order | customer | 201 order in PENDING_PAYMENT | 400, 409 OUT_OF_STOCK, 422 IDEMPOTENCY_KEY_REUSED, 503 CATALOG_UNAVAILABLE |
| GET /api/v1/orders?status&page&size | Order | customer (own orders), staff, admin | 200 page | 400, 403 |
| GET /api/v1/orders/{orderId} | Order | owner customer, staff, admin | 200 order with state and history | 404 |
| POST /api/v1/orders/{orderId}/accept | Order | staff | 200 ACCEPTED | 404, 409 INVALID_TRANSITION |
| POST /api/v1/orders/{orderId}/reject (reason) | Order | staff | 200 CANCELLED, refund triggered | 400, 404, 409 INVALID_TRANSITION |
| POST /api/v1/orders/{orderId}/ready | Order | staff | 200 READY_FOR_PICKUP | 404, 409 INVALID_TRANSITION |
| POST /api/v1/orders/{orderId}/cancel (reason) | Order | owner customer, admin | 200 CANCELLED | 404, 409 ORDER_ALREADY_ASSIGNED, 409 ORDER_IN_DELIVERY |
| GET /api/v1/payments?orderId | Payment | owner customer, admin | 200 transactions | 404 |
| GET /api/v1/deliveries/mine | Delivery | courier | 200 assigned deliveries with pickup zone and destination | 403 |
| GET /api/v1/deliveries/{deliveryId} | Delivery | assigned courier, staff, admin | 200 delivery | 404 |
| POST /api/v1/deliveries/{deliveryId}/start | Delivery | assigned courier | 200 IN_DELIVERY | 404, 409 INVALID_TRANSITION |
| POST /api/v1/deliveries/{deliveryId}/end | Delivery | assigned courier | 200 DELIVERED | 404, 409 INVALID_TRANSITION |
| POST /api/v1/deliveries/{deliveryId}/problem (reason) | Delivery | assigned courier | 200 FAILED | 400, 404, 409 |
| GET /api/v1/couriers, POST /api/v1/couriers | Delivery | admin | 200 / 201 | 400, 403 |
| GET /health/live, /health/ready, /metrics | every service | internal only, not routed | 200 / 503 | none |

Validation of POST /api/v1/orders: 1 to 20 lines, quantity 1 to 10 per line, every variantId must exist, and deliveryAddress.street, postalCode and city are required. Executable example:

```
curl -k -X POST https://shop.localhost/api/v1/orders \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: 6f1c2a8e-3b7d-4c55-9a51-0d2b1e7f9c10" \
  -H "Content-Type: application/json" \
  -d '{"lines":[{"variantId":"TSHIRT-BLUE-M","quantity":2}],"deliveryAddress":{"street":"12 rue des Lilas","postalCode":"69003","city":"Lyon"}}'

HTTP/1.1 201 Created
{"orderId":"8b0f3c2e-5d1a-4e7b-9c3f-2a6d8e1b4f70","state":"PENDING_PAYMENT","totalCents":3998,"currency":"EUR","version":1,"createdAt":"2026-12-01T10:15:00Z"}
```

Simulated external contract: the payment provider exposes POST /charges and POST /refunds (Idempotency-Key header; responses 200 SUCCEEDED, 402 DECLINED, 503 UNAVAILABLE; failure rate and latency set by environment variables). It is documented in the same OpenAPI folder.

### 3.2 Asynchronous messaging (RabbitMQ)

The machine-readable contract is an AsyncAPI 3.0 file (api/asyncapi.yaml). All events go through one durable topic exchange, shop.events, with the event type as routing key (for example order.created). Each consumer service has its own durable queue (catalog.events, order.events, payment.events, delivery.events, notification.events) bound to the routing keys it needs, so a slow consumer never blocks the others. Every message is persistent JSON with this envelope:

```
{"eventId":"3e9a7c10-1f2b-4d5e-8a6b-7c8d9e0f1a2b","type":"OrderCancelled","version":1,
 "occurredAt":"2026-12-01T10:20:31Z","correlationId":"c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f",
 "orderId":"8b0f3c2e-5d1a-4e7b-9c3f-2a6d8e1b4f70",
 "payload":{"reason":"CUSTOMER_REQUEST","previousState":"READY_FOR_PICKUP"}}
```

| Event | Producer | Consumers | Payload fields |
|---|---|---|---|
| OrderCreated | Order | Payment, Notification | customerId, totalCents, currency |
| PaymentSucceeded | Payment | Order, Notification | transactionId, amountCents |
| PaymentFailed | Payment | Order, Notification | reason (DECLINED, PROVIDER_UNAVAILABLE) |
| OrderAccepted | Order | Notification | staffId |
| OrderReady | Order | Delivery, Notification | pickupZone, deliveryAddress |
| CourierAssigned | Delivery | Order, Notification | deliveryId, courierId |
| DeliveryStarted | Delivery | Order, Notification | deliveryId |
| DeliveryCompleted | Delivery | Order, Notification | deliveryId, completedAt |
| DeliveryFailed | Delivery | Order, Notification | deliveryId, reason |
| OrderCancelled | Order | Payment, Catalog, Delivery, Notification | reason, previousState |
| PaymentRefunded | Payment | Order, Notification | transactionId, amountCents |

- **Publishing:** a producer writes the event to its outbox table in the same transaction as the state change; a relay in the same service publishes it with publisher confirms and marks it as sent; when the service has several replicas, each relay picks outbox rows with FOR UPDATE SKIP LOCKED. A crash between the commit and the publication delays the event but never loses it.
- **Delivery guarantee:** at least once. Consumers acknowledge manually, after their own transaction commits, with a prefetch of 10.
- **Duplicates:** each consumer stores processed eventIds in a processed_events table in the same transaction as its effect; a duplicate is acknowledged and ignored. The Notification Service is stateless and may send a duplicate alert, which is accepted.
- **Ordering:** no global ordering is assumed. The Order Service applies an event only if it is a valid transition from the current state; a late or stale event (for example CourierAssigned on a CANCELLED order) is acknowledged, logged and counted without changing the state.
- **Retries:** on a processing error the message goes to a per-queue retry queue with a 5 s TTL that routes it back; after 3 attempts (x-death count) it goes to the dead-letter queue <queue>.dlq.
- **Failed messages:** a non-empty dead-letter queue raises a Grafana alert; the admin inspects and replays messages through the RabbitMQ management UI (internal only), as described in the operations guide.

## 4. Technical mechanisms and tools

All tools are free and open source. Exact image tags are pinned in docker-compose.yml; the table gives the planned major versions. The final submission will mark each measure as implemented or planned.

| Need | Decision and tool | Components | Essential configuration | Verification |
|---|---|---|---|---|
| Routing and load balancing | Traefik v3 (MIT), single entry point | public APIs, Keycloak, Grafana | Docker provider with exposedByDefault=false; one router per /api/v1 prefix; round robin | Traefik dashboard; requests per replica in Traefik metrics (Exp 2) |
| Service discovery and replication | Docker DNS + Traefik Docker provider; docker compose --scale | order (2), delivery (2), others (1) | no container_name and no host port on replicated services | scale up and down during a k6 run; a new replica gets traffic without restarting Traefik |
| Health checks | /health/live (process) and /health/ready (database reachable; broker connected for notification-service, which only consumes) | all services | Docker healthcheck on /health/ready every 10 s; Traefik loadBalancer.healthCheck on the same path; a fallback router answers 503 on /api/ when a service has no healthy replica, instead of letting the request reach the SPA | stop PostgreSQL: services become unready and leave the pool |
| Automatic restart | restart: unless-stopped + autoheal container, because Docker alone restarts exited containers but not unhealthy ones; a lost broker connection is retried inside the service (1 s, doubling up to 10 s) instead of restarting it | all services | label autoheal=true | kill a process and freeze another; measure the time to healthy (Exp 3) |
| Timeouts and bounded retries | HTTP client timeouts; Traefik retry middleware on GET routes only; RabbitMQ retry queues | Order to Catalog (2 s, no retry on POST); Payment to provider (5 s, 3 attempts, same idempotency key); consumers (3 attempts, then DLQ) | values set by environment variables | Exp 3 and simulator fault injection |
| Circuit breaker | Not used: there is one synchronous internal call (Order to Catalog), protected by a 2 s timeout and a fast 503 | none | none | none |
| Saturation | Traefik rateLimit middleware; bounded connection pools; RabbitMQ prefetch | POST /api/v1/orders; all consumers | 50 req/s per client IP on order creation; pool of 10 per replica; prefetch 10 | k6 above the limit receives 429 instead of timeouts |
| Authentication | Keycloak 26 (Apache 2.0), OIDC Authorization Code + PKCE, RS256 access tokens valid 5 min | clients, all services | realm shop exported to keycloak/realm-export.json with test users per role and a shop-cli client for test scripts; self-registration for customers only | log in as each test user; tampered or expired token gives 401 (Exp 4) |
| Authorisation | JWT validation and role and scope checks in each service, with a standard OIDC library and cached JWKS | all services | expected issuer and audience; role matrix of section 3.1 | automated RBAC test suite (Exp 4) |
| Service-to-service calls | Implemented: private backend network, internal paths not routed. Planned: Keycloak client-credentials token for Order to Catalog | order, catalog | /internal/v1 not exposed by Traefik | a request to /internal/v1 from outside returns 404 |
| Secrets | git-ignored .env file, committed .env.example, no secret in images | all | one database password per service role | CI step scanning the repository for secrets |
| Encryption in transit | TLS at Traefik (mkcert certificate locally, Let's Encrypt on a public VM); plain HTTP inside the private networks (accepted limitation) | edge | HTTP redirected to HTTPS, TLS 1.2 minimum | curl -v shows TLS; port 80 redirects |
| Data protection | one database role per schema; passwords only in Keycloak; daily pg_dump to a volume | PostgreSQL | REVOKE on other schemas | a cross-schema SELECT fails |
| Logs | JSON logs on stdout (timestamp, level, service, correlationId, orderId), read with docker compose logs | all containers | json-file log driver with rotation (10 MB, 3 files) | docker compose logs \| grep <correlationId> shows every hop |
| Metrics and alerts | Prometheus 3 scraping services, Traefik and RabbitMQ; Grafana dashboards and alerts | all | 15 s scrape; alerts on service down, non-empty DLQ, service disconnected from the broker, p95 above target | dashboards used in every experiment |
| Correlation | X-Correlation-Id header and correlationId in the message envelope | all | generated if absent, copied to logs, calls and messages | follow one order end to end in the logs |
| Continuous integration | GitHub Actions: lint, unit tests, image build, docker compose config check | repository | runs on every push and pull request | green pipeline on the tagged commit |

## 5. Architectural Decision Records (ADRs)

### ADR-01: Event choreography with a single state owner

- **Status:** Accepted (changed from version 1).
- **Context:** the order workflow crosses four services and must handle cancellations and late events, with acceptance, cancellation and assignment happening almost at the same time. Version 1 chose orchestration, but its sequence diagrams were event-driven.
- **Decision:** event choreography over RabbitMQ. Each service reacts to the events it needs; the Order Service is the only owner of the order state and checks every incoming event against its state machine. One compensation event, OrderCancelled, triggers the refund, the stock release and the courier release.
- **Alternative considered:** orchestration from the Order Service with command and reply messages (ChargePayment, AssignCourier).
- **Consequences:** the flow is short and linear (pay, prepare, deliver), so choreography needs fewer messages and channels. The cost is that the whole flow is not written in one place: it is documented by the state machine and event tables, and followed at run time through the correlationId.

### ADR-02: One PostgreSQL instance, one schema and one role per service

- **Status:** Accepted (changed from version 1).
- **Context:** each service must own its data, on a single 8 GB host.
- **Decision:** one PostgreSQL 16 container with one schema and one login role per service; a role can only use its own schema. No cross-service join or foreign key.
- **Alternative considered:** one PostgreSQL container per service.
- **Consequences:** saves memory and keeps one backup procedure. PostgreSQL becomes a shared point of failure and shared I/O: if it stops, all stateful services become unready (verified by the health check test). Moving a schema to its own instance later only changes a connection string.

### ADR-03: Concurrency control on transitions and courier assignment

- **Status:** Accepted (Redis removed).
- **Context:** two delivery-service replicas may process a duplicated OrderReady, and a cancellation may race with an assignment (Diagram 4c).
- **Decision:** optimistic concurrency. Order transitions use UPDATE ... WHERE id = ? AND state = ? AND version = ?; zero rows updated means the request lost the race and gets 409. Assignment inserts into assignments with UNIQUE(order_id) and takes the courier with UPDATE couriers SET status = 'BUSY' WHERE id = ? AND status = 'FREE'.
- **Alternative considered:** pessimistic locking (SELECT ... FOR UPDATE) or a Redis distributed lock.
- **Consequences:** no extra component and no lock held across a network call; the database guarantees invariant I1 and the loser receives a fast 409. Clients must handle 409, and the delivery consumer must treat a unique-constraint error as "already assigned".

### ADR-04: Asynchronous messaging with RabbitMQ rather than Kafka

- **Status:** Accepted.
- **Context:** reliable delivery of eleven event types with retries and dead-lettering, at low volume (under 100 messages per second in the demonstration).
- **Decision:** RabbitMQ 4 (AMQP 0-9-1, MPL 2.0) with one topic exchange, one queue per consumer, retry queues and dead-letter queues.
- **Alternative considered:** Apache Kafka.
- **Consequences:** per-message acknowledgement, TTL-based retries and dead-letter queues are built in, and the broker runs in one small container. Events cannot be replayed from a log, which is acceptable because each service keeps its own state. The HTTP APIs do not depend on the broker: during an outage the services keep answering, new events wait in the outboxes and messages in the durable queues, and each service reconnects in the background (Experiment 3, run 5).

### ADR-05: Traefik as the single entry point

- **Status:** Accepted (replaces Kong and nginx).
- **Context:** the brief requires routing, load balancing and handling of added or removed instances. Version 1 stacked Kong and nginx. Kong Gateway OSS stopped at 3.9.1 (no open-source image from 3.10) and the OpenID Connect plugin drawn in version 1 is Enterprise-only. nginx open source resolves service names at start-up, so new replicas are ignored until a reload.
- **Decision:** Traefik v3 alone handles TLS termination, routing, rate limiting, round-robin load balancing and health checks, and discovers replicas through its Docker provider.
- **Alternative considered:** Kong 3.9.1 OSS in DB-less mode with its jwt plugin, or nginx alone.
- **Consequences:** one component less, and scaling without reconfiguration. Traefik open source does not validate JWTs, so authentication is done in the services (ADR-06).

### ADR-06: Keycloak, with token validation in each service

- **Status:** Accepted (replaces ZITADEL Cloud).
- **Context:** four roles and a per-order scope (a customer only sees their own orders), with free and self-hosted tools only.
- **Decision:** a self-hosted Keycloak issues RS256 JWTs. Each service validates the token (signature with cached JWKS, issuer, audience, expiry) and checks role and scope.
- **Alternative considered:** validating at the gateway and forwarding user headers to the services.
- **Consequences:** the scope check needs business data, so it has to be done in the service anyway; validating the token there as well avoids trusting headers on the internal network. The cost is one JWT library and the same configuration in every service.

### ADR-07: Open-source observability stack

- **Status:** Accepted (replaces SolarWinds).
- **Context:** follow one workflow across five services and measure the targets of section 1.4.
- **Decision:** Prometheus and Grafana for metrics and alerts. Logs stay in Docker (JSON on stdout) and are read with docker compose logs.
- **Alternative considered:** SolarWinds (commercial), or a log stack such as Loki or ELK.
- **Consequences:** free, and only two extra containers. Logs are not centralised: following a workflow relies on the shared correlationId and docker compose logs, which is enough on a single host. Loki and distributed tracing (OpenTelemetry) remain optional extensions.

## 6. Planned validation

Each experiment has a versioned script in tests/experiments/, runs on the host described in section 1.4, starts from the demonstration dataset (2,000 variants and 20 test users across the four roles) and records k6 and Prometheus results. Results will be compared with the targets of section 1.4 without extrapolating beyond the tested loads.

### Experiment 1: Concurrent transitions and repeated exchanges

- **Method:** a Python asyncio script runs 200 rounds. Each round sends, at the same instant, a cancellation and a staff acceptance on a PAID order, then a cancellation at the moment the staff marks another order ready, so that it races with automatic assignment by two delivery replicas. The script also re-sends POST /orders with the same Idempotency-Key and republishes already processed PaymentSucceeded and OrderReady messages (same eventId).
- **Checks:** SQL queries for invariants I1 to I4, one order per Idempotency-Key, one refund per cancelled paid order.
- **Expected outcome:** 0 invariant violations. Each race ends either CANCELLED (with refund, stock and courier released) or in the competing state with 409 for the loser; duplicates have no effect; the compensation count equals the number of cancelled paid orders.

### Experiment 2: Load levels and replication

- **Method:** k6 runs of 3 minutes. Load A: 5 order creations/s and 25 status reads/s. Load B: 20 order creations/s and 100 status reads/s. Load B is then repeated with order-service at 1 and at 2 replicas; Traefik distributes the requests, and the per-replica request count in Traefik metrics shows the distribution.
- **Metrics:** throughput, p95 and error rate of POST /orders and GET /orders/{id}, p95 transition latency, propagation delay (from PaymentSucceeded occurredAt to state PAID visible), CPU per container, queue backlog.
- **Expected outcome:** the targets of section 1.4 are met at load B with 2 replicas. Because all replicas share one host and one database, the gain of the second replica may be limited; the report identifies the bottleneck (order-service CPU, database or broker).

### Experiment 3: Failure of a workflow step

- **Method:** while k6 creates 5 orders/s, run 1 stops payment-service for 60 s and starts it again; run 2 makes the payment simulator unavailable for 60 s; run 3 kills one order-service replica; run 4 freezes one order-service replica; run 5 stops RabbitMQ for 60 s.
- **Expected outcome, run 1:** POST /orders still returns 201 PENDING_PAYMENT, catalog and tracking stay available, and OrderCreated messages wait in payment.events. After the restart every waiting order reaches PAID within 60 s, with no lost message and no double charge.
- **Expected outcome, run 2:** orders created during the outage end CANCELLED with reason PAYMENT_FAILED after 3 attempts, and their stock is released; the compensation count is reported.
- **Expected outcome, run 3:** Traefik stops routing to the dead replica with less than 1% failed requests, and the replica is healthy again within 30 s.
- **Expected outcome, run 4:** the frozen replica fails its health check, Traefik stops routing to it, and autoheal restarts it.
- **Expected outcome, run 5:** the APIs keep answering with less than 1% failed requests while RabbitMQ is stopped; new orders stay PENDING_PAYMENT with their events in the outboxes, the services reconnect on their own, and after the restart every order reaches PAID with no lost message and no double charge.

### Experiment 4: Role-based access control

- **Method:** automated pytest suite using the token of each test user.
- **Cases:** a courier calls POST /orders/{id}/accept (403); a customer calls POST /deliveries/{id}/end (403); courier B ends a delivery assigned to courier A (404); customer A reads customer B's order (404); a staff member calls POST /api/v1/items (403); no token (401); expired or tampered token (401); a call to /internal/v1/stock/reservations from outside (404).
- **Expected outcome:** 100% of these requests rejected with the listed code, each rejection logged with its correlationId.

### Experiment 5: Update and rollback of one service

- **Method:** update order-service from v1.0.0 to v1.1.0 (new optional field estimatedReadyAt, migration adding a nullable column) with 2 replicas, one replica at a time: start a new one, wait until it is healthy, stop an old one. Roll back to v1.0.0 the same way. k6 runs load A during both operations.
- **Expected outcome:** less than 1% failed requests and no lost order, since in-flight messages stay in the queues. The rollback needs no database restore because the migration is additive and v1.0.0 ignores the new column; a non-additive migration would require restoring the pre-update dump, as described in the update guide.
