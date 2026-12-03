#!/usr/bin/env bash
# Experiment 3: failure of a workflow step (docs/architecture-v2.md §6). k6 creates 5 orders/s and reads statuses
# during each run; the script injects the failure, measures recovery and reports the order states.
#   run 1  payment-service stopped for 60 s: orders still created (PENDING_PAYMENT), OrderCreated waits in
#          payment.events, every order PAID within 60 s after the restart, no double charge
#   run 2  payment provider unavailable for 60 s (simulator OUTAGE): orders cancelled PAYMENT_FAILED, stock released
#   run 3  one order-service replica killed: Traefik stops routing to it (< 1 % failed requests), back healthy < 30 s
#   run 4  one order-service replica frozen (SIGSTOP): unhealthy, restarted by autoheal
# Usage: tests/experiments/exp3-failure/run.sh [1|2|3|4]   (default: all). Needs sudo for runs 3 and 4 (kill a
# container process from the host).
set -euo pipefail
. "$(dirname "$0")/../../../scripts/lib.sh"
out=tests/experiments/results
mkdir -p "$out"

sql() { compose exec -T postgres psql -U "${POSTGRES_USER:-shop_admin}" -d "${POSTGRES_DB:-shop}" -At -F ' | ' -c "$1"; }
since() { sql "SELECT now()"; }
load() { CREATE_RATE=5 READ_RATE=25 TRANSITION_RATE=0 DURATION="$2" bash tests/experiments/k6/k6.sh "$1" >/dev/null 2>&1 & echo $!; }
wait_healthy() { # wait_healthy CONTAINER -> seconds until healthy
  local start=$SECONDS
  until [ "$(health_of "$1")" = healthy ]; do sleep 1; [ $((SECONDS - start)) -gt 300 ] && break; done
  echo $((SECONDS - start))
}
states() { sql "SELECT state, coalesce(cancellation_reason, '-'), count(*) FROM orders.orders WHERE created_at >= '$1' GROUP BY 1, 2 ORDER BY 1, 2"; }

run1() {
  log "Run 1: payment-service stopped for 60 s"
  local t0; t0="$(since)"; local k6; k6="$(load exp3-run1 3m)"
  sleep 30; compose stop payment-service; log "payment-service stopped"
  sleep 20; echo "backlog in payment.events: $(bash tests/experiments/prom.sh 'sum(rabbitmq_detailed_queue_messages{queue="payment.events"})')"
  sleep 40; compose start payment-service; local restart=$SECONDS; log "payment-service started"
  until [ "$(sql "SELECT count(*) FROM orders.orders WHERE created_at >= '$t0' AND state = 'PENDING_PAYMENT' AND created_at < now() - interval '10 seconds'")" = 0 ]; do
    sleep 2; [ $((SECONDS - restart)) -gt 180 ] && break
  done
  log "backlog processed $((SECONDS - restart)) s after the restart"
  wait "$k6" || true
  echo "## order states (orders created during run 1)"; states "$t0"
  echo "## double charges (must be empty)"; sql "SELECT order_id FROM payment.transactions WHERE type = 'CHARGE' GROUP BY 1 HAVING count(*) > 1"
}

run2() {
  log "Run 2: payment provider unavailable for 60 s"
  local t0; t0="$(since)"; local k6; k6="$(load exp3-run2 2m30s)"
  sleep 30; SIM_OUTAGE=true compose up -d --no-deps payment-simulator --wait; local outage; outage="$(since)"; log "provider down"
  sleep 60; SIM_OUTAGE=false compose up -d --no-deps payment-simulator --wait; local back; back="$(since)"; log "provider back"
  wait "$k6" || true; sleep 20
  echo "## states of the orders created during the outage (expected CANCELLED / PAYMENT_FAILED)"
  sql "SELECT state, coalesce(cancellation_reason, '-'), count(*) FROM orders.orders WHERE created_at BETWEEN '$outage' AND '$back' GROUP BY 1, 2"
  echo "## all orders of run 2"; states "$t0"
  echo "## reservations of payment-failed orders not released (must be 0)"
  sql "SELECT count(*) FROM orders.orders o JOIN catalog.reservations r ON r.order_id = o.id WHERE o.cancellation_reason = 'PAYMENT_FAILED' AND r.status <> 'RELEASED'"
}

host_pid() { docker inspect -f '{{.State.Pid}}' "$1"; }

run3() {
  log "Run 3: one order-service replica killed"
  local k6; k6="$(load exp3-run3 2m)"
  sleep 30
  local victim; victim="$(compose ps -q order-service | head -1)"
  sudo kill -KILL "$(host_pid "$victim")"; log "replica $victim killed"
  sleep 1; log "healthy again after $(wait_healthy "$victim") s"
  wait "$k6" || true
  grep -E 'http_req_failed|checks' "$out/exp3-run3.txt" || true
}

run4() {
  log "Run 4: one order-service replica frozen (autoheal)"
  local victim; victim="$(compose ps -q order-service | head -1)"
  sudo kill -STOP "$(host_pid "$victim")"; log "replica $victim frozen"
  local start=$SECONDS
  until [ "$(health_of "$victim")" = unhealthy ]; do sleep 1; done; log "unhealthy after $((SECONDS - start)) s"
  sleep 5; wait_healthy "$victim" >/dev/null; log "healthy again $((SECONDS - start)) s after the freeze (autoheal restart)"
  docker logs --since 5m "$(compose ps -q autoheal)" 2>&1 | tail -3
}

for r in "${@:-1 2 3 4}"; do
  for n in $r; do "run$n" | tee "$out/exp3-run$n-report.txt"; done
done
