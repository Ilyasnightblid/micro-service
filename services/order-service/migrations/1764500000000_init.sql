-- Up Migration
-- Schema `orders` (owned by role orders_svc, created by infra/postgres). Explicit SQL, no ORM.

CREATE TABLE orders (
  id                  uuid PRIMARY KEY,
  customer_id         text        NOT NULL,
  state               text        NOT NULL CHECK (state IN ('PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'READY_FOR_PICKUP',
                                    'ASSIGNED', 'IN_DELIVERY', 'DELIVERED', 'CANCELLED', 'DELIVERY_FAILED')),
  version             integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  total_cents         integer     NOT NULL CHECK (total_cents >= 0),
  currency            text        NOT NULL DEFAULT 'EUR',
  delivery_address    jsonb       NOT NULL,
  cancellation_reason text        CHECK (cancellation_reason IN ('CUSTOMER_REQUEST', 'STAFF_REJECTED', 'ADMIN_REQUEST', 'PAYMENT_FAILED')),
  idempotency_key     uuid        NOT NULL,
  request_hash        text        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- The key is scoped to the customer: another customer reusing a key never sees this order.
  UNIQUE (customer_id, idempotency_key)
);
-- Customer list and staff list, newest first (GET /api/v1/orders).
CREATE INDEX orders_customer_created_idx ON orders (customer_id, created_at DESC);
CREATE INDEX orders_state_created_idx ON orders (state, created_at DESC);
CREATE INDEX orders_created_idx ON orders (created_at DESC);

CREATE TABLE order_lines (
  order_id         uuid    NOT NULL REFERENCES orders (id),
  line_no          integer NOT NULL,
  variant_id       text    NOT NULL,
  quantity         integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (order_id, line_no)
);

-- One row per transition (and one for the creation).
CREATE TABLE order_history (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid        NOT NULL REFERENCES orders (id),
  state    text        NOT NULL,
  at       timestamptz NOT NULL DEFAULT now(),
  by       text        NOT NULL,
  reason   text
);
CREATE INDEX order_history_order_idx ON order_history (order_id, id);

-- Transactional outbox: written in the same transaction as the state change, published by the relay (iteration 3).
CREATE TABLE outbox (
  event_id    uuid PRIMARY KEY,
  type        text        NOT NULL,
  routing_key text        NOT NULL,
  payload     jsonb       NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX outbox_unsent_idx ON outbox (created_at) WHERE sent_at IS NULL;

-- Consumer deduplication by eventId (iteration 3).
CREATE TABLE processed_events (
  event_id     uuid PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE processed_events;
DROP TABLE outbox;
DROP TABLE order_history;
DROP TABLE order_lines;
DROP TABLE orders;
