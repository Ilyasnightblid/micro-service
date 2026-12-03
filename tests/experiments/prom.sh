#!/usr/bin/env bash
# Query Prometheus (published on 127.0.0.1:9090 of the server) and print "labels value" lines.
#   tests/experiments/prom.sh 'PROMQL'
set -euo pipefail
curl -s --max-time 10 http://127.0.0.1:${PROMETHEUS_PORT:-9090}/api/v1/query --data-urlencode "query=$1" \
  | jq -r '.data.result[] | "\(.metric | del(.__name__) | to_entries | map("\(.key)=\(.value)") | join(",")) \(.value[1])"'
