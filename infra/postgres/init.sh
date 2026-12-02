#!/bin/bash
# Creates one schema + one login role per stateful service (ADR-02: database-per-schema).
# Runs once at first container start via /docker-entrypoint-initdb.d/.
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  -- Service roles: each can only access its own schema.
  CREATE ROLE orders_svc   LOGIN PASSWORD '$ORDERS_DB_PASSWORD';
  CREATE ROLE catalog_svc  LOGIN PASSWORD '$CATALOG_DB_PASSWORD';
  CREATE ROLE payment_svc  LOGIN PASSWORD '$PAYMENT_DB_PASSWORD';
  CREATE ROLE delivery_svc LOGIN PASSWORD '$DELIVERY_DB_PASSWORD';

  -- One schema per service, owned by its role.
  CREATE SCHEMA orders   AUTHORIZATION orders_svc;
  CREATE SCHEMA catalog  AUTHORIZATION catalog_svc;
  CREATE SCHEMA payment  AUTHORIZATION payment_svc;
  CREATE SCHEMA delivery AUTHORIZATION delivery_svc;

  -- No cross-schema access through public.
  REVOKE ALL ON SCHEMA public FROM PUBLIC;
EOSQL
