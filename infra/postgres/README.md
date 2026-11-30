# infra/postgres

One PostgreSQL 16 instance for the four stateful services (ADR-02), started by `docker-compose.yml` (service `postgres`,
volume `pg_data`, not published outside the compose network).

## What `init/01-schemas.sh` does
Runs **once**, when the data volume is empty (`docker-entrypoint-initdb.d`):

| Schema | Login role | Password variable (`.env`) |
|---|---|---|
| `orders` | `orders_svc` | `ORDERS_DB_PASSWORD` |
| `catalog` | `catalog_svc` | `CATALOG_DB_PASSWORD` |
| `payment` | `payment_svc` | `PAYMENT_DB_PASSWORD` |
| `delivery` | `delivery_svc` | `DELIVERY_DB_PASSWORD` |

Each role owns its schema (its `search_path` points to it) and has no privilege on the others or on `public`,
so a cross-schema query fails. Tables are created by each service's own migrations, not here.

## Operations
```bash
docker compose exec postgres psql -U postgres -d shop                 # admin shell
docker compose exec postgres psql -U orders_svc -d shop -c '\dt'      # what a service role sees
docker compose exec postgres psql -U orders_svc -d shop -c 'SELECT * FROM catalog.variants'   # permission denied (ADR-02 check)
```
Changing a password in `.env` after the first start does **not** update the role: either `ALTER ROLE … PASSWORD`
in psql, or reset everything with `docker compose down -v` (destroys all data).
