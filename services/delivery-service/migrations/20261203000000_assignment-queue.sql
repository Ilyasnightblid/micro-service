-- Up Migration

-- Orders ready for pickup that wait for a free courier. A row is turned into a delivery as soon as a courier
-- is FREE (on OrderReady, when a delivery ends or fails, when an assignment is cancelled, or when a courier
-- is registered), oldest first.
CREATE TABLE pending_assignments (
  order_id         UUID        PRIMARY KEY,
  pickup_zone      TEXT        NOT NULL,
  delivery_address JSONB       NOT NULL,
  correlation_id   TEXT        NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_pending_assignments_created_at ON pending_assignments (created_at);

-- Invariant I1, courier side: at most one active delivery per courier.
CREATE UNIQUE INDEX idx_deliveries_courier_active
  ON deliveries (courier_id) WHERE state IN ('ASSIGNED', 'IN_DELIVERY');

CREATE INDEX idx_deliveries_courier_id ON deliveries (courier_id);

-- Demo couriers: their ids are the Keycloak user ids of courier1..courier4 (keycloak/realm-export.json);
-- courier1 (Lea Martin) is created by the first migration.
INSERT INTO couriers (id, name, phone, status) VALUES
  ('5a1f0c2d-8e3b-4d6a-9f70-1b2c3d4e5f61', 'Hugo Bernard', '+33 6 12 34 56 79', 'FREE'),
  ('5a1f0c2d-8e3b-4d6a-9f70-1b2c3d4e5f62', 'Ines Petit',   '+33 6 12 34 56 80', 'FREE'),
  ('5a1f0c2d-8e3b-4d6a-9f70-1b2c3d4e5f63', 'Nora Robert',  '+33 6 12 34 56 81', 'FREE')
ON CONFLICT (id) DO NOTHING;

-- Down Migration

DELETE FROM couriers WHERE id IN (
  '5a1f0c2d-8e3b-4d6a-9f70-1b2c3d4e5f61', '5a1f0c2d-8e3b-4d6a-9f70-1b2c3d4e5f62', '5a1f0c2d-8e3b-4d6a-9f70-1b2c3d4e5f63');
DROP INDEX IF EXISTS idx_deliveries_courier_id;
DROP INDEX IF EXISTS idx_deliveries_courier_active;
DROP TABLE IF EXISTS pending_assignments;
