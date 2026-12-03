-- Up Migration

CREATE TABLE transactions (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        UUID        NOT NULL,
  customer_id     TEXT        NOT NULL,
  type            TEXT        NOT NULL CHECK (type IN ('CHARGE', 'REFUND')),
  status          TEXT        NOT NULL CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  amount_cents    INTEGER     NOT NULL CHECK (amount_cents > 0),
  currency        TEXT        NOT NULL DEFAULT 'EUR',
  attempts        INTEGER     NOT NULL DEFAULT 1,
  failure_reason  TEXT,
  provider_ref    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, type)
);

CREATE TABLE cancelled_orders (
  order_id  UUID        PRIMARY KEY,
  at        TIMESTAMPTZ NOT NULL DEFAULT now()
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

-- Down Migration

DROP TABLE IF EXISTS processed_events;
DROP TABLE IF EXISTS outbox;
DROP TABLE IF EXISTS cancelled_orders;
DROP TABLE IF EXISTS transactions;
