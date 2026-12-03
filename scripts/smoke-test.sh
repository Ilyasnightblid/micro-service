#!/usr/bin/env bash
# End-to-end check of a running stack, through Traefik over HTTPS (run on the server after scripts/deploy.sh).
# J1 order -> payment -> accept -> ready -> automatic assignment -> start -> end; J2 cancellation with refund;
# access denials (401, 403, 404); HTTP->HTTPS redirect; Prometheus targets and alerts. Needs curl and jq.
# Exit code 0 when every check passes.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
command -v jq >/dev/null || die "jq is required (apt install jq)"

host="${SHOP_HOSTNAME:-shop.localhost}"
port=""; [ "${HTTPS_PORT:-443}" != 443 ] && port=":${HTTPS_PORT}"
API="https://${host}${port}"
AUTH="https://auth.${host}${port}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
passed=0 failed=0

check() { # check LABEL EXPECTED ACTUAL   (EXPECTED may be "a|b")
  if [[ "|$2|" == *"|$3|"* ]]; then passed=$((passed + 1)); printf '  \033[32mok\033[0m   %s\n' "$1"
  else failed=$((failed + 1)); printf '  \033[31mFAIL\033[0m %s (expected %s, got %s)\n' "$1" "$2" "$3"; fi
}

# call METHOD PATH TOKEN [JSON] [extra curl args...] -> prints the HTTP status, body in $TMP/body
call() {
  local method="$1" path="$2" token="$3" body="${4:-}"; shift 4 2>/dev/null || shift $#
  local args=(-sk --max-time 15 -o "$TMP/body" -w '%{http_code}' -X "$method" "$API$path")
  [ -n "$token" ] && args+=(-H "authorization: Bearer $token")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' -d "$body")
  curl "${args[@]}" "$@"
}
json() { jq -r "$1" "$TMP/body"; }

token() {
  curl -sk --max-time 15 "$AUTH/realms/shop/protocol/openid-connect/token" \
    -d grant_type=password -d client_id=shop-cli -d username="$1" -d password="$1" | jq -r '.access_token // empty'
}

# wait_for ORDER_ID STATE TOKEN -> waits up to 30 s, prints the last state
wait_for() {
  local state=""
  for _ in $(seq 30); do
    call GET "/api/v1/orders/$1" "$3" >/dev/null; state="$(json .state)"
    [ "$state" = "$2" ] && break
    sleep 1
  done
  echo "$state"
}

new_order() { # new_order TOKEN VARIANT -> prints orderId
  call POST /api/v1/orders "$1" "{\"lines\":[{\"variantId\":\"$2\",\"quantity\":1}],\"deliveryAddress\":{\"street\":\"12 rue des Lilas\",\"postalCode\":\"69003\",\"city\":\"Lyon\"}}" \
    -H "idempotency-key: $(cat /proc/sys/kernel/random/uuid)" >/dev/null
  json '.orderId // empty'
}

log "Smoke test on $API"

echo "Entry point"
check "HTTP redirects to HTTPS" "301|302|307|308" "$(curl -s -o /dev/null -w '%{http_code}' "http://${host}:${HTTP_PORT:-80}/")"
check "SPA served" 200 "$(call GET / '')"
check "catalog is public" 200 "$(call GET '/api/v1/items?size=1' '')"
check "internal path not routed" 404 "$(call POST /internal/v1/stock/reservations '' '{}')"

echo "Identity"
CUSTOMER="$(token customer1)"; CUSTOMER2="$(token customer2)"; STAFF="$(token staff1)"; ADMIN="$(token admin1)"
check "Keycloak issues tokens" yes "$([ -n "$CUSTOMER" ] && [ -n "$STAFF" ] && [ -n "$ADMIN" ] && echo yes || echo no)"
declare -A COURIERS
for c in courier1 courier2 courier3 courier4; do COURIERS[$c]="$(token "$c")"; done

echo "J1 nominal workflow"
ORDER="$(new_order "$CUSTOMER" DEMO-001-M)"
check "order created" yes "$([ -n "$ORDER" ] && echo yes || echo no)"
check "payment captured (PAID)" PAID "$(wait_for "$ORDER" PAID "$CUSTOMER")"
check "courier cannot accept (403)" 403 "$(call POST "/api/v1/orders/$ORDER/accept" "${COURIERS[courier1]}")"
check "other customer cannot read (404)" 404 "$(call GET "/api/v1/orders/$ORDER" "$CUSTOMER2")"
check "no token (401)" 401 "$(call GET "/api/v1/orders/$ORDER" '')"
# Tamper the first character of the signature: all its 6 bits count (the last one also carries padding bits,
# so replacing it can leave the decoded signature unchanged).
SIG="${CUSTOMER##*.}"; FIRST=A; [ "${SIG:0:1}" = A ] && FIRST=B
check "tampered token (401)" 401 "$(call GET "/api/v1/orders/$ORDER" "${CUSTOMER%.*}.${FIRST}${SIG:1}")"
check "staff accepts" 200 "$(call POST "/api/v1/orders/$ORDER/accept" "$STAFF")"
check "staff marks ready" 200 "$(call POST "/api/v1/orders/$ORDER/ready" "$STAFF")"
check "courier assigned automatically" ASSIGNED "$(wait_for "$ORDER" ASSIGNED "$CUSTOMER")"
check "customer cannot cancel after assignment (409)" 409 "$(call POST "/api/v1/orders/$ORDER/cancel" "$CUSTOMER")"
DELIVERY="" OWNER=""
for c in "${!COURIERS[@]}"; do
  call GET '/api/v1/deliveries/mine?state=ASSIGNED&size=100' "${COURIERS[$c]}" >/dev/null
  id="$(jq -r --arg o "$ORDER" '.items[]? | select(.orderId == $o) | .deliveryId' "$TMP/body")"
  if [ -n "$id" ]; then DELIVERY="$id"; OWNER="$c"; fi
done
check "assigned courier sees the delivery" yes "$([ -n "$DELIVERY" ] && echo yes || echo no)"
if [ -n "$DELIVERY" ]; then
  other=courier1; [ "$OWNER" = courier1 ] && other=courier2
  check "another courier cannot end it (404)" 404 "$(call POST "/api/v1/deliveries/$DELIVERY/end" "${COURIERS[$other]}")"
  check "customer cannot end it (403)" 403 "$(call POST "/api/v1/deliveries/$DELIVERY/end" "$CUSTOMER")"
  check "courier starts" 200 "$(call POST "/api/v1/deliveries/$DELIVERY/start" "${COURIERS[$OWNER]}")"
  check "order IN_DELIVERY" IN_DELIVERY "$(wait_for "$ORDER" IN_DELIVERY "$CUSTOMER")"
  check "courier ends" 200 "$(call POST "/api/v1/deliveries/$DELIVERY/end" "${COURIERS[$OWNER]}")"
  check "order DELIVERED" DELIVERED "$(wait_for "$ORDER" DELIVERED "$CUSTOMER")"
fi

echo "J2 cancellation with refund"
ORDER2="$(new_order "$CUSTOMER" DEMO-002-M)"
check "payment captured (PAID)" PAID "$(wait_for "$ORDER2" PAID "$CUSTOMER")"
check "customer cancels" 200 "$(call POST "/api/v1/orders/$ORDER2/cancel" "$CUSTOMER" '{"reason":"smoke test"}')"
refunded=""
for _ in $(seq 30); do
  call GET "/api/v1/payments?orderId=$ORDER2" "$CUSTOMER" >/dev/null
  refunded="$(jq -r '[.items[]? | select(.type == "REFUND" and .status == "SUCCEEDED")] | length' "$TMP/body")"
  [ "$refunded" = 1 ] && break
  sleep 1
done
check "exactly one refund" 1 "$refunded"
check "staff cannot read payments (403)" 403 "$(call GET "/api/v1/payments?orderId=$ORDER2" "$STAFF")"

echo "Observability"
prom() { curl -s --max-time 5 "${PROMETHEUS_URL:-http://127.0.0.1:${PROMETHEUS_PORT:-9090}}/api/v1/query" --data-urlencode "query=$1" | jq -r '.data.result[0].value[1] // "0"'; }
check "every service has a healthy replica (no ServiceDown alert)" 0 "$(prom 'count(ALERTS{alertname="ServiceDown",alertstate="firing"})')"
counted=no
for _ in $(seq 10); do  # Prometheus scrapes every 15 s
  [ "$(prom 'sum(orders_created_total)')" != 0 ] && { counted=yes; break; }
  sleep 3
done
check "orders counted in Prometheus" yes "$counted"

echo
log "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
