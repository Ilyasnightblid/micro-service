-- Up Migration
-- Schema `delivery` (owned by role delivery_svc, created by infra/postgres). Explicit SQL, no ORM.

CREATE TABLE couriers (
  id         text PRIMARY KEY, -- Keycloak user id (token sub)
  name       text        NOT NULL,
  phone      text,
  status     text        NOT NULL CHECK (status IN ('FREE', 'BUSY', 'OFF')),
  free_since timestamptz NOT NULL DEFAULT now(), -- the courier free for the longest time is assigned first
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX couriers_free_idx ON couriers (free_since) WHERE status = 'FREE';

CREATE TABLE deliveries (
  id               uuid PRIMARY KEY,
  order_id         uuid        NOT NULL,
  courier_id       text        NOT NULL REFERENCES couriers (id),
  state            text        NOT NULL CHECK (state IN ('ASSIGNED', 'IN_DELIVERY', 'DELIVERED', 'FAILED', 'CANCELLED')),
  pickup_zone      text        NOT NULL,
  delivery_address jsonb       NOT NULL,
  assigned_at      timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  ended_at         timestamptz,
  failure_reason   text
);
-- Invariant I1: at most one non-cancelled delivery per order, and one active delivery per courier.
CREATE UNIQUE INDEX deliveries_one_per_order ON deliveries (order_id) WHERE state <> 'CANCELLED';
CREATE UNIQUE INDEX deliveries_one_active_per_courier ON deliveries (courier_id) WHERE state IN ('ASSIGNED', 'IN_DELIVERY');
CREATE INDEX deliveries_courier_idx ON deliveries (courier_id, assigned_at DESC);

-- OrderCancelled received, so that a late OrderReady is ignored.
CREATE TABLE cancelled_orders (
  order_id uuid PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox (
  event_id    uuid PRIMARY KEY,
  type        text        NOT NULL,
  routing_key text        NOT NULL,
  payload     jsonb       NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX outbox_unsent_idx ON outbox (created_at) WHERE sent_at IS NULL;

CREATE TABLE processed_events (
  event_id     uuid PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- Demo couriers. Fixed ids: the Keycloak realm export (iteration 4) gives the courier accounts the same user ids.
INSERT INTO couriers (id, name, phone, status) VALUES
  ('c0000000-0000-4000-8000-000000000001', 'Lea Martin', '+33 6 11 11 11 11', 'FREE'),
  ('c0000000-0000-4000-8000-000000000002', 'Hugo Bernard', '+33 6 22 22 22 22', 'FREE'),
  ('c0000000-0000-4000-8000-000000000003', 'Ines Petit', '+33 6 33 33 33 33', 'FREE');

-- Down Migration
DROP TABLE processed_events;
DROP TABLE outbox;
DROP TABLE cancelled_orders;
DROP TABLE deliveries;
DROP TABLE couriers;
