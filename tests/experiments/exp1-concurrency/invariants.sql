-- Invariants of docs/architecture-v2.md §1.3, checked across the schemas as the PostgreSQL superuser.
-- Each line: check | number of violations (must be 0), then the compensation count.
SELECT 'I1 one active delivery per order', count(*) FROM (
  SELECT order_id FROM delivery.deliveries WHERE state <> 'CANCELLED' GROUP BY order_id HAVING count(*) > 1) v
UNION ALL
SELECT 'I1 one active delivery per courier', count(*) FROM (
  SELECT courier_id FROM delivery.deliveries WHERE state IN ('ASSIGNED', 'IN_DELIVERY') GROUP BY courier_id HAVING count(*) > 1) v
UNION ALL
-- I2: once a final state is recorded, no later history row has another state.
SELECT 'I2 no transition out of a final state', count(*)
  FROM orders.order_history f
  JOIN orders.order_history h ON h.order_id = f.order_id AND h.id > f.id AND h.state <> f.state
 WHERE f.state IN ('DELIVERED', 'CANCELLED', 'DELIVERY_FAILED')
UNION ALL
SELECT 'I2 order state = last history state', count(*) FROM orders.orders o
 WHERE o.state <> (SELECT state FROM orders.order_history WHERE order_id = o.id ORDER BY id DESC LIMIT 1)
UNION ALL
-- I3: every cancelled order whose payment was captured has exactly one refund, and nothing else is refunded.
SELECT 'I3 one refund per cancelled paid order', count(*)
  FROM orders.orders o
  JOIN payment.transactions c ON c.order_id = o.id AND c.type = 'CHARGE' AND c.status = 'SUCCEEDED'
 WHERE o.state = 'CANCELLED'
   AND (SELECT count(*) FROM payment.transactions r WHERE r.order_id = o.id AND r.type = 'REFUND' AND r.status = 'SUCCEEDED') <> 1
UNION ALL
SELECT 'I3 no refund of an order that is not cancelled', count(*)
  FROM payment.transactions r JOIN orders.orders o ON o.id = r.order_id
 WHERE r.type = 'REFUND' AND o.state <> 'CANCELLED'
UNION ALL
-- I4: stock never negative; the reservation of a cancelled order is released, and only those.
SELECT 'I4 no negative stock', count(*) FROM catalog.variants WHERE stock < 0
UNION ALL
SELECT 'I4 cancelled order released', count(*)
  FROM orders.orders o JOIN catalog.reservations r ON r.order_id = o.id
 WHERE o.state = 'CANCELLED' AND r.status <> 'RELEASED'
UNION ALL
SELECT 'I4 only cancelled orders released', count(*)
  FROM catalog.reservations r JOIN orders.orders o ON o.id = r.order_id
 WHERE r.status = 'RELEASED' AND o.state <> 'CANCELLED'
UNION ALL
SELECT 'one order per Idempotency-Key', count(*) FROM (
  SELECT idempotency_key FROM orders.orders GROUP BY idempotency_key HAVING count(*) > 1) v;

-- Compensation count (information): the number of refunds must equal the number of cancelled paid orders.
SELECT 'info: cancelled paid orders', count(*)
  FROM orders.orders o JOIN payment.transactions c ON c.order_id = o.id AND c.type = 'CHARGE' AND c.status = 'SUCCEEDED'
 WHERE o.state = 'CANCELLED';
SELECT 'info: refunds', count(*) FROM payment.transactions WHERE type = 'REFUND' AND status = 'SUCCEEDED';
