# delivery-service

**Delivery & logistics**: couriers, automatic assignment, delivery progress. Contract: `api/openapi/delivery.yaml`.
Runs with 2 replicas.

## Responsibility
- On `OrderReady`, the order joins a waiting list (`pending_assignments`). A FREE courier is assigned at once when
  there is one; otherwise the order waits and is assigned as soon as a courier becomes free (delivery ended, failed,
  assignment cancelled, courier registered), oldest order first. A 5 s sweep in each replica is the safety net.
  Waiting for a courier is a business state, not an error: it never goes to the retry queue or the DLQ.
- No double assignment (invariant I1): order and courier rows are taken with `FOR UPDATE SKIP LOCKED`, and partial
  unique indexes allow one active delivery per order and per courier.
- Courier actions on their own deliveries: start, end, problem. Transitions are idempotent by state.
- On `OrderCancelled`: remember the order (a late `OrderReady` is ignored), drop it from the waiting list, cancel an
  ASSIGNED delivery and free its courier.

## Endpoints
| Endpoint | Access | Result |
|---|---|---|
| `GET /api/v1/deliveries/mine?state&page&size` | courier | own deliveries |
| `GET /api/v1/deliveries/{id}` | assigned courier, staff, admin | delivery, 404 outside scope |
| `POST /api/v1/deliveries/{id}/start` | assigned courier | ASSIGNED → IN_DELIVERY |
| `POST /api/v1/deliveries/{id}/end` | assigned courier | IN_DELIVERY → DELIVERED, courier FREE |
| `POST /api/v1/deliveries/{id}/problem` `{reason}` | assigned courier | IN_DELIVERY → FAILED, courier FREE |
| `GET /api/v1/couriers`, `POST /api/v1/couriers` | admin | list, register (courierId = Keycloak user id) |
| `GET /health/live`, `/health/ready`, `/metrics` | not routed | probes (ready = database + broker), Prometheus |

## Data (schema `delivery`)
`couriers` (id = Keycloak `sub`; courier1..courier4 seeded), `deliveries`, `pending_assignments`,
`cancelled_orders`, `outbox`, `processed_events`.

## Events
Consumes `OrderReady`, `OrderCancelled` (queue `delivery.events`).
Publishes `CourierAssigned`, `DeliveryStarted`, `DeliveryCompleted`, `DeliveryFailed` (outbox).

## Metrics
`courier_assignments_total`, `delivery_transitions_total{to}`, `orders_waiting_for_courier`, `couriers_free`,
plus the shared HTTP and messaging metrics.

## Run
```bash
npm install && npx tsc --noEmit
docker compose up -d --build delivery-service
```
