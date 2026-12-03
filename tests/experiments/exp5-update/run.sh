#!/usr/bin/env bash
# Experiment 5: update and rollback of one service (docs/architecture-v2.md §6), under load A.
#   v1.0.0 = the current checkout; v1.1.0 = v1.0.0 + v1.1.0.patch (new optional field estimatedReadyAt,
#   migration adding a nullable column). Both images are built here and tagged 1.0.0 / 1.1.0.
#   order-service 1.0.0 -> 1.1.0 -> 1.0.0 with scripts/update.sh (one replica at a time) while k6 runs load A.
# Expected: < 1 % failed requests, no lost order; the rollback needs no restore (additive migration).
# With published images, skip the builds: SKIP_BUILD=1 (the tags must exist in GHCR).
set -euo pipefail
. "$(dirname "$0")/../../../scripts/lib.sh"
out=tests/experiments/results
mkdir -p "$out"
image="${REGISTRY:-ghcr.io/ilyasnightblid/micro-service}/order-service"

if [ -z "${SKIP_BUILD:-}" ]; then
  log "Building order-service 1.0.0 (current checkout) and 1.1.0 (checkout + patch)"
  docker build -q -t "$image:1.0.0" --build-arg SERVICE=order-service .
  work="$(mktemp -d)"; trap 'git worktree remove --force "$work/v1.1.0" 2>/dev/null; rm -rf "$work"' EXIT
  git worktree add --quiet --detach "$work/v1.1.0" HEAD
  git -C "$work/v1.1.0" apply "$ROOT/tests/experiments/exp5-update/v1.1.0.patch"
  docker build -q -t "$image:1.1.0" --build-arg SERVICE=order-service "$work/v1.1.0"
fi

bash scripts/update.sh order-service 1.0.0
orders_before="$(compose exec -T postgres psql -U "${POSTGRES_USER:-shop_admin}" -d "${POSTGRES_DB:-shop}" -At -c 'SELECT count(*) FROM orders.orders')"

log "Load A for 5 minutes; update after 60 s, rollback after 180 s"
CREATE_RATE=5 READ_RATE=25 TRANSITION_RATE=1 DURATION=5m bash tests/experiments/k6/k6.sh exp5-update >/dev/null 2>&1 &
k6=$!
sleep 60
start=$SECONDS; bash scripts/update.sh order-service 1.1.0; log "update took $((SECONDS - start)) s"
log "Columns of orders.orders now: $(compose exec -T postgres psql -U "${POSTGRES_USER:-shop_admin}" -d "${POSTGRES_DB:-shop}" -At -c "SELECT string_agg(column_name, ',') FROM information_schema.columns WHERE table_schema = 'orders' AND table_name = 'orders'")"
sleep 60
start=$SECONDS; bash scripts/update.sh order-service 1.0.0; log "rollback took $((SECONDS - start)) s"
wait "$k6" || true

orders_after="$(compose exec -T postgres psql -U "${POSTGRES_USER:-shop_admin}" -d "${POSTGRES_DB:-shop}" -At -c 'SELECT count(*) FROM orders.orders')"
{
  echo "orders created during the experiment: $((orders_after - orders_before))"
  echo "k6 summary:"; grep -E 'http_req_failed|http_reqs|checks|kind:create' "$out/exp5-update.txt" || true
  echo "orders still PENDING_PAYMENT after 60 s (must be 0):"
  compose exec -T postgres psql -U "${POSTGRES_USER:-shop_admin}" -d "${POSTGRES_DB:-shop}" -At \
    -c "SELECT count(*) FROM orders.orders WHERE state = 'PENDING_PAYMENT' AND created_at < now() - interval '60 seconds'"
} | tee "$out/exp5-report.txt"
