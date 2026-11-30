-- Up Migration
-- Schema `catalog` (owned by role catalog_svc, created by infra/postgres). Explicit SQL, no ORM.

CREATE TABLE items (
  id          uuid PRIMARY KEY,
  name        text    NOT NULL,
  description text,
  category    text    NOT NULL CHECK (category IN ('TSHIRT', 'SHIRT', 'TROUSERS', 'DRESS', 'JACKET', 'SHOES', 'ACCESSORY')),
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  currency    text    NOT NULL DEFAULT 'EUR',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX items_category_idx ON items (category, created_at);

-- stock = available quantity (reserved units are already subtracted). CHECK is the last safety net of invariant I4.
CREATE TABLE variants (
  variant_id text    PRIMARY KEY,
  item_id    uuid    NOT NULL REFERENCES items (id),
  position   integer NOT NULL,
  size       text    NOT NULL,
  colour     text    NOT NULL,
  stock      integer NOT NULL CHECK (stock >= 0)
);
CREATE INDEX variants_item_idx ON variants (item_id, position);

CREATE TABLE reservations (
  id          uuid PRIMARY KEY,
  order_id    uuid        NOT NULL UNIQUE, -- idempotency of the reservation call
  status      text        NOT NULL CHECK (status IN ('RESERVED', 'RELEASED')),
  total_cents integer     NOT NULL CHECK (total_cents >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz
);

CREATE TABLE reservation_lines (
  reservation_id   uuid    NOT NULL REFERENCES reservations (id),
  line_no          integer NOT NULL,
  variant_id       text    NOT NULL REFERENCES variants (variant_id),
  quantity         integer NOT NULL CHECK (quantity > 0),
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (reservation_id, line_no)
);

CREATE TABLE processed_events (
  event_id     uuid PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- Demo catalog (fixed ids so that scripts and experiments can rely on them).
INSERT INTO items (id, name, description, category, price_cents) VALUES
  ('a1000000-0000-4000-8000-000000000001', 'Basic T-shirt', 'Organic cotton, regular fit', 'TSHIRT', 1999),
  ('a1000000-0000-4000-8000-000000000002', 'Oxford shirt', 'Button-down collar', 'SHIRT', 4499),
  ('a1000000-0000-4000-8000-000000000003', 'Slim jeans', 'Stretch denim', 'TROUSERS', 5999),
  ('a1000000-0000-4000-8000-000000000004', 'Summer dress', 'Linen, knee length', 'DRESS', 6999),
  ('a1000000-0000-4000-8000-000000000005', 'Limited edition jacket', 'Only a few units: used by the stock conflict experiment', 'JACKET', 12999),
  ('a1000000-0000-4000-8000-000000000006', 'Canvas sneakers', 'Vulcanised sole', 'SHOES', 4999);

INSERT INTO variants (variant_id, item_id, position, size, colour, stock) VALUES
  ('TSHIRT-BLUE-S',  'a1000000-0000-4000-8000-000000000001', 1, 'S', 'blue', 500),
  ('TSHIRT-BLUE-M',  'a1000000-0000-4000-8000-000000000001', 2, 'M', 'blue', 500),
  ('TSHIRT-BLUE-L',  'a1000000-0000-4000-8000-000000000001', 3, 'L', 'blue', 500),
  ('TSHIRT-WHITE-M', 'a1000000-0000-4000-8000-000000000001', 4, 'M', 'white', 500),
  ('SHIRT-WHITE-M',  'a1000000-0000-4000-8000-000000000002', 1, 'M', 'white', 100),
  ('SHIRT-WHITE-L',  'a1000000-0000-4000-8000-000000000002', 2, 'L', 'white', 100),
  ('JEANS-BLUE-40',  'a1000000-0000-4000-8000-000000000003', 1, '40', 'blue', 100),
  ('JEANS-BLUE-42',  'a1000000-0000-4000-8000-000000000003', 2, '42', 'blue', 100),
  ('DRESS-RED-S',    'a1000000-0000-4000-8000-000000000004', 1, 'S', 'red', 50),
  ('DRESS-RED-M',    'a1000000-0000-4000-8000-000000000004', 2, 'M', 'red', 50),
  ('JACKET-BLACK-M', 'a1000000-0000-4000-8000-000000000005', 1, 'M', 'black', 3),
  ('SNEAKER-WHITE-42', 'a1000000-0000-4000-8000-000000000006', 1, '42', 'white', 80),
  ('SNEAKER-WHITE-43', 'a1000000-0000-4000-8000-000000000006', 2, '43', 'white', 80);

-- Down Migration
DROP TABLE processed_events;
DROP TABLE reservation_lines;
DROP TABLE reservations;
DROP TABLE variants;
DROP TABLE items;
