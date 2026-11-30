#!/bin/sh
# End-to-end smoke test of the running stack (needs only curl). Run on the server after `docker compose up -d`,
# with DEV_AUTH=true in .env (header identity until Keycloak).
#   J1: order -> payment -> staff accept/ready -> courier assigned -> start -> end -> DELIVERED
#   J2: order -> payment -> customer cancel -> stock released + refund (PaymentRefunded in the history)
# Usage: scripts/smoke-test.sh [base_url]     (default http://localhost:8000)
set -eu
BASE=${1:-http://localhost:8000}
CUSTOMER="smoke-customer-$$"
FAILED=0

say() { printf '\n== %s\n' "$*"; }
ok() { printf '  ok   %s\n' "$*"; }
ko() { printf '  FAIL %s\n' "$*"; FAILED=1; }
field() { grep -o "\"$1\":\"\{0,1\}[^\",}]*" | head -1 | sed 's/.*:"\{0,1\}//'; } # first value of a JSON field (no jq)
uuid() { cat /proc/sys/kernel/random/uuid; }

as() { # as <role> <user> <method> <path> [json body]
  role=$1 user=$2 method=$3 path=$4
  if [ $# -ge 5 ]; then
    curl -s -X "$method" -H "X-Dev-Role: $role" -H "X-Dev-User: $user" -H 'Content-Type: application/json' \
      -H "Idempotency-Key: $(uuid)" -d "$5" "$BASE$path"
  else
    curl -s -X "$method" -H "X-Dev-Role: $role" -H "X-Dev-User: $user" "$BASE$path"
  fi
}

wait_state() { # wait_state <orderId> <state> [seconds]
  i=0
  while [ "$i" -lt "${3:-20}" ]; do
    state=$(as customer "$CUSTOMER" GET "/api/v1/orders/$1" | field state)
    [ "$state" = "$2" ] && { ok "order reached $2"; return 0; }
    sleep 1; i=$((i + 1))
  done
  ko "order $1 is $state, expected $2"; return 1
}

stock_of() { curl -s "$BASE/api/v1/items/a1000000-0000-4000-8000-000000000001" | sed -n "s/.*\"variantId\":\"$1\",[^}]*\"stock\":\([0-9]*\).*/\1/p"; }

ORDER_BODY='{"lines":[{"variantId":"TSHIRT-BLUE-M","quantity":2}],"deliveryAddress":{"street":"12 rue des Lilas","postalCode":"69003","city":"Lyon"}}'

say "Health"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/items")
[ "$code" = 200 ] && ok "catalog reachable through Traefik" || ko "GET /api/v1/items answered $code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/orders")
[ "$code" = 401 ] && ok "orders without identity -> 401" || ko "GET /api/v1/orders without identity answered $code"

say "J1: order to delivery"
before=$(stock_of TSHIRT-BLUE-M)
ORDER=$(as customer "$CUSTOMER" POST /api/v1/orders "$ORDER_BODY" | field orderId)
[ -n "$ORDER" ] && ok "order $ORDER created" || { ko "order not created"; exit 1; }
after=$(stock_of TSHIRT-BLUE-M)
[ "$after" -eq $((before - 2)) ] && ok "stock reserved ($before -> $after)" || ko "stock $before -> $after"
wait_state "$ORDER" PAID
as staff smoke-staff POST "/api/v1/orders/$ORDER/accept" | field state | grep -q ACCEPTED && ok "staff accepted" || ko "accept"
as staff smoke-staff POST "/api/v1/orders/$ORDER/ready" | field state | grep -q READY_FOR_PICKUP && ok "staff marked ready" || ko "ready"
wait_state "$ORDER" ASSIGNED
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'X-Dev-Role: customer' -H "X-Dev-User: $CUSTOMER" "$BASE/api/v1/orders/$ORDER/cancel")
[ "$code" = 409 ] && ok "customer cancel after assignment -> 409" || ko "cancel after assignment answered $code"
DELIVERY=""; COURIER=""
for c in 1 2 3; do
  id="c0000000-0000-4000-8000-00000000000$c"
  d=$(as courier "$id" GET '/api/v1/deliveries/mine?state=ASSIGNED' | sed -n "s/.*\"deliveryId\":\"\([^\"]*\)\",\"orderId\":\"$ORDER\".*/\1/p")
  [ -n "$d" ] && { DELIVERY=$d; COURIER=$id; }
done
[ -n "$DELIVERY" ] && ok "delivery $DELIVERY assigned to $COURIER" || { ko "no courier found for the order"; exit 1; }
as courier "$COURIER" POST "/api/v1/deliveries/$DELIVERY/start" | field state | grep -q IN_DELIVERY && ok "courier started" || ko "start"
wait_state "$ORDER" IN_DELIVERY
as courier "$COURIER" POST "/api/v1/deliveries/$DELIVERY/end" | field state | grep -q DELIVERED && ok "courier ended" || ko "end"
wait_state "$ORDER" DELIVERED

say "J2: cancellation after payment -> stock released + refund"
before=$(stock_of TSHIRT-BLUE-M)
ORDER2=$(as customer "$CUSTOMER" POST /api/v1/orders "$ORDER_BODY" | field orderId)
[ -n "$ORDER2" ] && ok "order $ORDER2 created" || { ko "order not created"; exit 1; }
wait_state "$ORDER2" PAID
as customer "$CUSTOMER" POST "/api/v1/orders/$ORDER2/cancel" | field state | grep -q CANCELLED && ok "customer cancelled" || ko "cancel"
i=0; refunded=""
while [ "$i" -lt 20 ] && [ -z "$refunded" ]; do
  refunded=$(as admin smoke-admin GET "/api/v1/payments?orderId=$ORDER2" | grep -o '"type":"REFUND","status":"SUCCEEDED"' || true)
  sleep 1; i=$((i + 1))
done
[ -n "$refunded" ] && ok "refund succeeded (compensation)" || ko "no succeeded refund"
sleep 1
after=$(stock_of TSHIRT-BLUE-M)
[ "$after" -eq "$before" ] && ok "stock released ($before -> $after)" || ko "stock $before -> $after"
as customer "$CUSTOMER" GET "/api/v1/orders/$ORDER2" | grep -q 'Refunded' && ok "refund in the order history" || ko "refund not in history"

say "Result"
if [ "$FAILED" -eq 0 ]; then echo "  ALL CHECKS PASSED"; else echo "  SOME CHECKS FAILED (see above; logs: docker compose logs --tail 50)"; exit 1; fi
