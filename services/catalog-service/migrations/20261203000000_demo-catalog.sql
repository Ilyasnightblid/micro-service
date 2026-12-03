-- Up Migration

-- Demonstration dataset (docs/architecture-v2.md §1.4 and §6): about 2,000 product variants.
-- 400 items, 5 variants each, 1,000 units per variant so that the 3-minute load tests never run out of stock.
-- Ids are derived from md5 so that the dataset is identical on every deployment.
WITH demo AS (
  SELECT n,
         (ARRAY['TSHIRT', 'SHIRT', 'TROUSERS', 'DRESS', 'JACKET', 'SHOES', 'ACCESSORY'])[1 + n % 7] AS category,
         (ARRAY['black', 'white', 'blue', 'red', 'green'])[1 + n % 5] AS colour
    FROM generate_series(1, 400) AS n
)
INSERT INTO items (id, name, description, category, price_cents)
SELECT md5('demo-item-' || n)::uuid,
       'Demo ' || lower(category) || ' ' || lpad(n::text, 3, '0'),
       'Demonstration item',
       category,
       990 + (n % 50) * 100
  FROM demo;

WITH demo AS (
  SELECT n,
         (ARRAY['TSHIRT', 'SHIRT', 'TROUSERS', 'DRESS', 'JACKET', 'SHOES', 'ACCESSORY'])[1 + n % 7] AS category,
         (ARRAY['black', 'white', 'blue', 'red', 'green'])[1 + n % 5] AS colour
    FROM generate_series(1, 400) AS n
),
-- Five variants per item: clothing sizes, shoe sizes, or five colours for one-size accessories.
variant AS (
  SELECT d.n, v.ord, d.category,
         CASE d.category
           WHEN 'SHOES' THEN (ARRAY['40', '41', '42', '43', '44'])[v.ord]
           WHEN 'ACCESSORY' THEN 'ONE_SIZE'
           ELSE (ARRAY['XS', 'S', 'M', 'L', 'XL'])[v.ord]
         END AS size,
         CASE d.category
           WHEN 'ACCESSORY' THEN (ARRAY['black', 'white', 'blue', 'red', 'green'])[v.ord]
           ELSE d.colour
         END AS colour
    FROM demo d CROSS JOIN generate_series(1, 5) AS v(ord)
)
INSERT INTO variants (variant_id, item_id, size, colour, stock)
SELECT 'DEMO-' || lpad(n::text, 3, '0') || '-' || CASE WHEN category = 'ACCESSORY' THEN upper(colour) ELSE size END,
       md5('demo-item-' || n)::uuid,
       size,
       colour,
       1000
  FROM variant;

-- Down Migration

DELETE FROM variants WHERE variant_id LIKE 'DEMO-%';
DELETE FROM items WHERE description = 'Demonstration item';
