-- Up Migration

-- Orders: core table with optimistic concurrency (version column).
CREATE TABLE orders (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id         TEXT        NOT NULL,
  state               TEXT        NOT NULL DEFAULT 'PENDING_PAYMENT',
  version             INTEGER     NOT NULL DEFAULT 1,
  total_cents         INTEGER     NOT NULL,
  currency            TEXT        NOT NULL DEFAULT 'EUR',
  delivery_address    JSONB       NOT NULL,
  cancellation_reason TEXT,
  idempotency_key     UUID        UNIQUE,
  request_hash        TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Order lines: items in the order.
CREATE TABLE order_lines (
  order_id         UUID    NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  variant_id       TEXT    NOT NULL,
  quantity         INTEGER NOT NULL CHECK (quantity >= 1 AND quantity <= 10),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (order_id, variant_id)
);

-- History: one row per state transition for auditing.
CREATE TABLE order_history (
  id       SERIAL      PRIMARY KEY,
  order_id UUID        NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  state    TEXT        NOT NULL,
  at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  "by"     TEXT,
  reason   TEXT
);

-- Outbox: events written in the same transaction as state changes.
-- A relay (iteration 3) publishes unsent rows to RabbitMQ and marks them sent.
CREATE TABLE outbox (
  event_id    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  type        TEXT        NOT NULL,
  routing_key TEXT        NOT NULL,
  payload     JSONB       NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ
);

-- Processed events: idempotent consumption of incoming events (iteration 3).
CREATE TABLE processed_events (
  event_id     UUID        PRIMARY KEY,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Indexes for common query patterns.
CREATE INDEX idx_orders_customer_id      ON orders (customer_id);
CREATE INDEX idx_orders_state            ON orders (state);
CREATE INDEX idx_orders_created_at       ON orders (created_at DESC);
CREATE INDEX idx_order_history_order_id  ON order_history (order_id);
CREATE INDEX idx_outbox_unsent           ON outbox (created_at) WHERE sent_at IS NULL;

-- Down Migration

DROP TABLE IF EXISTS processed_events;
DROP TABLE IF EXISTS outbox;
DROP TABLE IF EXISTS order_history;
DROP TABLE IF EXISTS order_lines;
DROP TABLE IF EXISTS orders;
