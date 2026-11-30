-- Up Migration
-- Schema `payment` (owned by role payment_svc, created by infra/postgres). Explicit SQL, no ORM.

-- One CHARGE and at most one REFUND per order (invariant I3: exactly one refund per cancelled paid order).
CREATE TABLE transactions (
  id             uuid PRIMARY KEY,
  order_id       uuid        NOT NULL,
  customer_id    text        NOT NULL,
  type           text        NOT NULL CHECK (type IN ('CHARGE', 'REFUND')),
  status         text        NOT NULL CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  amount_cents   integer     NOT NULL CHECK (amount_cents >= 0),
  currency       text        NOT NULL DEFAULT 'EUR',
  attempts       integer     NOT NULL DEFAULT 0,
  failure_reason text        CHECK (failure_reason IN ('DECLINED', 'PROVIDER_UNAVAILABLE')),
  provider_ref   text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, type)
);

-- OrderCancelled received (possibly before OrderCreated, or while the charge is in progress).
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

-- Down Migration
DROP TABLE processed_events;
DROP TABLE outbox;
DROP TABLE cancelled_orders;
DROP TABLE transactions;
