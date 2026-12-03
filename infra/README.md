# infra

Configuration files mounted into the infrastructure containers by `docker-compose.yml`.

| Folder | Content |
|---|---|
| `postgres/init.sh` | First start of PostgreSQL: one login role and one schema per service (`search_path` = own schema, no access to the others), Keycloak database |
| `traefik/dynamic/tls.yml` | Default TLS certificate (`certs/`) and TLS 1.2 minimum |
| `traefik/dynamic/middlewares.yml` | Rate limit on order creation (50 req/s per IP), retry of GET requests on another replica |
| `traefik/dynamic/api-fallback.yml` | `/api/` requests of a service with no healthy replica get `503` from Traefik instead of falling through to the SPA (`404`) |
| `certs/` | `cert.pem` / `key.pem` created by `scripts/certs.sh` (git-ignored) |
| `prometheus/prometheus.yml` | Scrape every 15 s: each replica of each service (Docker DNS), Traefik, RabbitMQ queues |
| `prometheus/alerts.yml` | Alert rules: service down, non-empty DLQ, p95 above the targets, propagation delay, orders waiting for a courier |
| `grafana/provisioning/` | Prometheus data source and dashboard provider |
| `grafana/dashboards/shop-overview.json` | Dashboard used in the demonstration and the experiments |
| `rabbitmq/enabled_plugins` | Management UI, Prometheus endpoint, shovel (to move dead-lettered messages back) |

The init script only runs on an empty `pg_data` volume: after changing it, reset the dataset (`docker compose down -v`).
