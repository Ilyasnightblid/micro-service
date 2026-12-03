#!/bin/bash
# Creates one schema + one login role per stateful service (ADR-02: database-per-schema).
# Runs once, at the first start of the container on an empty pg_data volume (/docker-entrypoint-initdb.d/).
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

  -- Unqualified table names resolve to the role's own schema (migrations and queries never name it).
  ALTER ROLE orders_svc   SET search_path = orders;
  ALTER ROLE catalog_svc  SET search_path = catalog;
  ALTER ROLE payment_svc  SET search_path = payment;
  ALTER ROLE delivery_svc SET search_path = delivery;

  -- No cross-schema access through public.
  REVOKE ALL ON SCHEMA public FROM PUBLIC;
EOSQL

# Keycloak uses its own database in the same instance (architecture V2 §2.2).
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  CREATE ROLE keycloak_svc LOGIN PASSWORD '$KEYCLOAK_DB_PASSWORD';
  CREATE DATABASE keycloak OWNER keycloak_svc;
EOSQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname keycloak <<-EOSQL
  ALTER SCHEMA public OWNER TO keycloak_svc;
EOSQL
