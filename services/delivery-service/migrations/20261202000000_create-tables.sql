-- Up Migration

CREATE TABLE couriers (
  id      TEXT PRIMARY KEY,
  name    TEXT NOT NULL,
  phone   TEXT,
  status  TEXT NOT NULL CHECK (status IN ('FREE', 'BUSY', 'OFF')) DEFAULT 'FREE'
);

CREATE TABLE deliveries (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         UUID        NOT NULL,
  courier_id       TEXT        NOT NULL REFERENCES couriers(id),
  state            TEXT        NOT NULL CHECK (state IN ('ASSIGNED', 'IN_DELIVERY', 'DELIVERED', 'FAILED', 'CANCELLED')) DEFAULT 'ASSIGNED',
  pickup_zone      TEXT        NOT NULL,
  delivery_address JSONB       NOT NULL,
  assigned_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at       TIMESTAMPTZ,
  ended_at         TIMESTAMPTZ,
  failure_reason   TEXT
);

-- Invariant I1: one non-cancelled delivery per order.
CREATE UNIQUE INDEX idx_deliveries_order_active
  ON deliveries (order_id) WHERE state <> 'CANCELLED';

CREATE TABLE cancelled_orders (
  order_id UUID PRIMARY KEY,
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE outbox (
  event_id    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  type        TEXT        NOT NULL,
  routing_key TEXT        NOT NULL,
  payload     JSONB       NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ
);

CREATE TABLE processed_events (
  event_id     UUID        PRIMARY KEY,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_outbox_unsent ON outbox (created_at) WHERE sent_at IS NULL;

-- Seed: one demo courier for testing.
INSERT INTO couriers (id, name, phone, status) VALUES
  ('5a1f0c2d-8e3b-4d6a-9f70-1b2c3d4e5f60', 'Lea Martin', '+33 6 12 34 56 78', 'FREE');

-- Down Migration

DROP TABLE IF EXISTS processed_events;
DROP TABLE IF EXISTS outbox;
DROP TABLE IF EXISTS cancelled_orders;
DROP TABLE IF EXISTS deliveries;
DROP TABLE IF EXISTS couriers;
