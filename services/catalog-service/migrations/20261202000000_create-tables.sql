-- Up Migration

CREATE TABLE items (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT        NOT NULL,
  description TEXT,
  category    TEXT        NOT NULL,
  price_cents INTEGER     NOT NULL CHECK (price_cents >= 0),
  currency    TEXT        NOT NULL DEFAULT 'EUR',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE variants (
  variant_id  TEXT        PRIMARY KEY,
  item_id     UUID        NOT NULL REFERENCES items(id),
  size        TEXT        NOT NULL,
  colour      TEXT        NOT NULL,
  stock       INTEGER     NOT NULL DEFAULT 0 CHECK (stock >= 0)
);

CREATE TABLE reservations (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID        NOT NULL UNIQUE,
  status      TEXT        NOT NULL CHECK (status IN ('RESERVED', 'RELEASED')) DEFAULT 'RESERVED',
  total_cents INTEGER     NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ
);

CREATE TABLE reservation_lines (
  reservation_id UUID    NOT NULL REFERENCES reservations(id),
  variant_id     TEXT    NOT NULL REFERENCES variants(variant_id),
  quantity       INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL,
  PRIMARY KEY (reservation_id, variant_id)
);

CREATE TABLE processed_events (
  event_id     UUID        PRIMARY KEY,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed data: demo items and variants for testing.
INSERT INTO items (id, name, description, category, price_cents) VALUES
  ('a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', 'Basic T-shirt', 'Cotton crew neck', 'TSHIRT', 1999),
  ('b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e', 'Slim Jeans', 'Stretch denim', 'TROUSERS', 4999);

INSERT INTO variants (variant_id, item_id, size, colour, stock) VALUES
  ('TSHIRT-BLUE-M',  'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', 'M', 'blue', 20),
  ('TSHIRT-BLUE-L',  'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', 'L', 'blue', 15),
  ('TSHIRT-RED-M',   'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', 'M', 'red', 10),
  ('JEANS-BLACK-32',  'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e', '40', 'black', 8),
  ('JEANS-BLUE-34',   'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e', '42', 'blue', 12);

-- Down Migration

DROP TABLE IF EXISTS processed_events;
DROP TABLE IF EXISTS reservation_lines;
DROP TABLE IF EXISTS reservations;
DROP TABLE IF EXISTS variants;
DROP TABLE IF EXISTS items;
