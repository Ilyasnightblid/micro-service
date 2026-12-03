# Implementation notes: decisions and differences from the architecture document V2

The implementation follows `architecture-v2.md`. This page lists what was decided while implementing (gaps of V2)
and where the running system differs from V2, so that the Google Doc can be updated (version 3) and the final report
can "identify differences from the initial version", as the brief requires.

## Decisions on points left open by V2

| Topic | Decision | Why |
|---|---|---|
| No free courier on `OrderReady` | The order waits in `pending_assignments` and is assigned as soon as a courier is FREE (end, problem, cancelled assignment, courier registered, 5 s sweep per replica). It never goes to the retry queue or the DLQ | Waiting for a courier is a business state, not a failure; retrying 3 times then dead-lettering would lose orders after 15 s |
| Order id | Derived from the `Idempotency-Key` (UUID v5-like hash) | Two concurrent retries of the same request get the same order id, so the catalog (idempotent by orderId) reserves the stock once |
| Payment crash in the middle of a charge or refund | The eventId is marked processed only at the end; a PENDING charge is sent again with the same provider Idempotency-Key; steps on the same order are serialised with a PostgreSQL advisory lock | No order stuck in PENDING_PAYMENT, no lost refund, exactly one refund when a cancellation races with a charge (I3) |
| `attempts` of a transaction | Attempts of the last provider call (1 to 3, as in the contract) | Contract range |
| Lost broker connection | The service keeps running and reconnects in the background (1 s doubling up to 10 s), then redeclares its topology and resumes consuming; readiness depends on the database only (except notification-service); metric `amqp_connected`, alert `BrokerDisconnected` | First version exited and relied on Docker restarts: experiment 3 run 5 showed the whole API down during a broker outage (54 % failed requests). The outbox makes the broker unnecessary for the API |
| Role check vs validation | Roles are checked before the request is validated (`preValidation`) | A caller without the role always gets 403, never a 400 revealing the schema |
| Replay of dead-lettered messages | RabbitMQ shovel plugins enabled: *Move messages* from `<queue>.dlq` to `<queue>` in the management UI | The admin procedure of §3.2 needs a replay tool |
| Daily dump | `pg-backup` container: `pg_dumpall` once a day into the `pg_backups` volume, 7 days kept; `scripts/backup.sh` / `restore.sh` | §4 "daily pg_dump to a volume" |
| Demo dataset | Catalog migration with 400 items × 5 variants (2,005 variants, 1,000 units each); 20 Keycloak users (`customer1`…`12`, `staff1`…`3`, `courier1`…`4`, `admin1`, password = username); couriers seeded with the Keycloak ids | §6 dataset |
| Keycloak clients | `shop-web` (SPA, Authorization Code + PKCE) in addition to `shop-cli` and `shop-api`; audience mapper adds `shop-api` to the access tokens | The SPA needs its own public client; services check the audience |
| Demo SPA | Vite + TypeScript + oidc-client-ts, no framework, served by nginx behind Traefik; Keycloak endpoints derived from the hostname (`auth.<host>`) | §2.3 "Mini SPA" |

## Differences from V2

| V2 says | Implemented | Reason |
|---|---|---|
| Network `ops` internal | `ops` is not internal | Docker cannot publish a port (even on 127.0.0.1) for a container attached only to internal networks; Prometheus and the RabbitMQ UI are published on 127.0.0.1 for SSH tunnels |
| Grafana exposed through Traefik | At `grafana.<host>` (sub-domain) with its own login | A sub-path needs Grafana's sub-path mode; a sub-domain needs no setting |
| Keycloak on networks edge + data | edge + backend + data | The services fetch the JWKS from `keycloak:8080` on the backend network |
| Rate limit and GET retry "middlewares" | Defined in `infra/traefik/dynamic/middlewares.yml` (file provider) | Docker-label middlewares on a non-routed container are ignored by Traefik |
| TLS: mkcert locally, Let's Encrypt on a public VM | Both: `scripts/certs.sh` (mkcert, else self-signed openssl) and the override `docker-compose.letsencrypt.yml` | |
| Admin UI ports | Configurable (`PROMETHEUS_PORT`, `RABBITMQ_UI_PORT`) | Port conflicts with other projects on the same host |

## Not delivered (possible extensions)

Order modification, support chat, estimated delivery time (only in the v1.1.0 patch used by experiment 5), live
courier geolocation, autoscaling, centralised logs (Loki) and distributed tracing (OpenTelemetry), Keycloak
client-credentials token for the internal Order → Catalog call (the call is protected by the private network only).
