# API and message contracts

| File | Content |
|---|---|
| `openapi/order.yaml` | Order Service: create, list, get, accept, reject, ready, cancel. Also holds the common rules (auth, errors, pagination, correlation). |
| `openapi/catalog.yaml` | Catalog & Inventory: items, stock, internal stock reservation |
| `openapi/payment.yaml` | Payment: read-only transactions of an order |
| `openapi/delivery.yaml` | Delivery & Logistics: courier deliveries (start, end, problem), courier registration |
| `openapi/notification.yaml` | Notification: health and metrics only (alerts are logged) |
| `openapi/payment-simulator.yaml` | Simulated payment provider, with failure injection |
| `asyncapi.yaml` | The 11 RabbitMQ events: producers, consumers, queues, envelope, retries, dead-letter queues |

Check the files:

```bash
pipx run openapi-spec-validator api/openapi/*.yaml
npx @asyncapi/cli validate api/asyncapi.yaml
```

## Executable examples

Prerequisites: the stack is running (`docker compose up -d`), `curl` and `jq` are installed.
`-k` accepts the local development certificate. The test users come from `keycloak/realm-export.json`
(demo only; the `shop-cli` client allows password login for scripts and tests).

```bash
API=https://shop.localhost
token() {  # usage: token <username> <password>
  curl -sk -X POST https://auth.shop.localhost/realms/shop/protocol/openid-connect/token \
    -d grant_type=password -d client_id=shop-cli -d username="$1" -d password="$2" | jq -r .access_token
}
CUSTOMER=$(token customer1 customer1); STAFF=$(token staff1 staff1); COURIER=$(token courier1 courier1)
new_order() {  # creates one order for customer1 and prints its orderId
  curl -sk -X POST "$API/api/v1/orders" \
    -H "Authorization: Bearer $CUSTOMER" -H "Idempotency-Key: $(uuidgen)" -H "Content-Type: application/json" \
    -d '{"lines":[{"variantId":"TSHIRT-BLUE-M","quantity":2}],"deliveryAddress":{"street":"12 rue des Lilas","postalCode":"69003","city":"Lyon"}}' \
    | jq -r .orderId
}
```

### Nominal workflow

```bash
# 1. Customer browses and orders (201, state PENDING_PAYMENT)
curl -sk "$API/api/v1/items?size=5" | jq '.items[].variants[].variantId'
ORDER=$(new_order)

# 2. Payment runs asynchronously: a moment later the state is PAID
curl -sk "$API/api/v1/orders/$ORDER" -H "Authorization: Bearer $CUSTOMER" | jq .state

# 3. Staff accepts, then marks the order ready (a courier is assigned automatically: ASSIGNED)
curl -sk -X POST "$API/api/v1/orders/$ORDER/accept" -H "Authorization: Bearer $STAFF" | jq .state
curl -sk -X POST "$API/api/v1/orders/$ORDER/ready"  -H "Authorization: Bearer $STAFF" | jq .state

# 4. Courier sees the delivery, starts it and ends it (order DELIVERED)
DELIVERY=$(curl -sk "$API/api/v1/deliveries/mine?state=ASSIGNED" -H "Authorization: Bearer $COURIER" \
  | jq -r --arg o "$ORDER" '.items[] | select(.orderId==$o) | .deliveryId')
curl -sk -X POST "$API/api/v1/deliveries/$DELIVERY/start" -H "Authorization: Bearer $COURIER" | jq .state
curl -sk -X POST "$API/api/v1/deliveries/$DELIVERY/end"   -H "Authorization: Bearer $COURIER" | jq .state
curl -sk "$API/api/v1/orders/$ORDER" -H "Authorization: Bearer $CUSTOMER" | jq '{state, history}'
```

### Idempotent retry

```bash
KEY=$(uuidgen); BODY='{"lines":[{"variantId":"TSHIRT-BLUE-M","quantity":1}],"deliveryAddress":{"street":"12 rue des Lilas","postalCode":"69003","city":"Lyon"}}'
for i in 1 2; do
  curl -sk -X POST "$API/api/v1/orders" -H "Authorization: Bearer $CUSTOMER" \
    -H "Idempotency-Key: $KEY" -H "Content-Type: application/json" -d "$BODY" | jq -r .orderId
done   # prints the same orderId twice: only one order and one reservation exist
```

### Cancellation and refund

```bash
ORDER2=$(new_order); sleep 2   # wait until PAID, so that a refund is needed
curl -sk -X POST "$API/api/v1/orders/$ORDER2/cancel" -H "Authorization: Bearer $CUSTOMER" \
  -H "Content-Type: application/json" -d '{"reason":"Ordered the wrong size"}' | jq .state       # CANCELLED
curl -sk "$API/api/v1/payments?orderId=$ORDER2" -H "Authorization: Bearer $CUSTOMER" \
  | jq '.items[] | {type, status}'                                                              # CHARGE then REFUND
# After assignment the customer gets 409 ORDER_ALREADY_ASSIGNED.
```

### Access denied

```bash
curl -sk -o /dev/null -w '%{http_code}\n' -X POST "$API/api/v1/orders/$ORDER/accept" -H "Authorization: Bearer $COURIER"  # 403 wrong role
curl -sk -o /dev/null -w '%{http_code}\n' "$API/api/v1/orders/$ORDER" -H "Authorization: Bearer $(token customer2 customer2)"  # 404 other customer's order
curl -sk -o /dev/null -w '%{http_code}\n' "$API/api/v1/orders/$ORDER"                                                       # 401 no token
curl -sk -o /dev/null -w '%{http_code}\n' -X POST "$API/internal/v1/stock/reservations"                                    # 404 internal path not routed
```

### Follow one workflow in the logs

```bash
docker compose logs --no-log-prefix | grep '"correlationId":"c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f"'
```
