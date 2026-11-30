#!/bin/sh
# Runs once, on the first start of an empty data volume (docker-entrypoint-initdb.d).
# One schema + one login role per stateful service (ADR-02). A role owns its schema and has no
# privilege on the others, so a cross-schema query fails. Passwords come from the environment (.env).
set -eu

create_service() {
  schema="$1"
  role="$2"
  password="$3"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -v role="$role" -v schema="$schema" -v password="$password" <<'SQL'
CREATE ROLE :"role" LOGIN PASSWORD :'password';
CREATE SCHEMA :"schema" AUTHORIZATION :"role";
ALTER ROLE :"role" SET search_path = :"schema";
GRANT CONNECT ON DATABASE :"DBNAME" TO :"role";
SQL
}

# Nobody may create objects in the shared public schema.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON DATABASE "$POSTGRES_DB" FROM PUBLIC;
SQL

create_service orders   orders_svc   "$ORDERS_DB_PASSWORD"
create_service catalog  catalog_svc  "$CATALOG_DB_PASSWORD"
create_service payment  payment_svc  "$PAYMENT_DB_PASSWORD"
create_service delivery delivery_svc "$DELIVERY_DB_PASSWORD"
