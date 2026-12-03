#!/usr/bin/env bash
# Experiment 2: load levels and replication (docs/architecture-v2.md §6), 3 minutes per run.
#   Load A: 5 orders/s + 25 status reads/s (+ 1 staff acceptance/s), order-service x2
#   Load B: 20 orders/s + 100 status reads/s (+ 2 acceptances/s), order-service x2, then x1
# Results: tests/experiments/results/exp2-*.json|txt (k6) and exp2-*-prometheus.txt (propagation delay,
# requests per replica, CPU). Traefik distributes the requests between the replicas (round robin).
set -euo pipefail
. "$(dirname "$0")/../../../scripts/lib.sh"
out=tests/experiments/results
prom="bash tests/experiments/prom.sh"

run() { # run NAME CREATE READ TRANSITION REPLICAS
  log "$1: $2 orders/s, $3 reads/s, $4 transitions/s, order-service x$5"
  compose up -d --no-deps --scale "order-service=$5" order-service --wait
  sleep 10
  CREATE_RATE=$2 READ_RATE=$3 TRANSITION_RATE=$4 DURATION=3m bash tests/experiments/k6/k6.sh "$1" || true
  {
    echo "# $1 — measured over the last 3 minutes"
    echo "## p95 state propagation delay (s), by event"
    $prom 'histogram_quantile(0.95, sum by (le, type) (rate(order_state_propagation_seconds_bucket[3m])))'
    echo "## requests per order-service replica (req/s)"
    $prom 'sum by (instance) (rate(http_request_duration_seconds_count{job="order-service"}[3m]))'
    echo "## CPU per service (cores)"
    $prom 'sum by (job) (rate(process_cpu_seconds_total{job=~".+-service"}[3m]))'
    echo "## max queue depth"
    $prom 'max_over_time(sum by (queue) (rabbitmq_detailed_queue_messages)[3m:15s])'
  } > "$out/$1-prometheus.txt"
  cat "$out/$1-prometheus.txt"
  sleep 30 # let the backlog drain before the next run
}

run exp2-load-A-x2 5 25 1 2
run exp2-load-B-x2 20 100 2 2
run exp2-load-B-x1 20 100 2 1
compose up -d --no-deps --scale order-service=2 order-service --wait
log "Done: compare the p95 and error rates in $out/exp2-*.txt with the targets of section 1.4"
