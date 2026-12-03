#!/usr/bin/env bash
# Run tests/experiments/k6/load.js with the local k6, or with the grafana/k6 image when k6 is not installed.
#   tests/experiments/k6/k6.sh NAME [k6 run options...]
# Writes tests/experiments/results/NAME.json (k6 summary) and NAME.txt (console summary).
# Variables: CREATE_RATE, READ_RATE, TRANSITION_RATE, DURATION (see load.js). The shop is reached on this host.
set -euo pipefail
. "$(dirname "$0")/../../../scripts/lib.sh"

name="$1"; shift
out=tests/experiments/results
mkdir -p "$out"
envs=(-e "BASE=https://${SHOP_HOSTNAME:-shop.localhost}" -e TARGET_IP=127.0.0.1
      -e "CREATE_RATE=${CREATE_RATE:-5}" -e "READ_RATE=${READ_RATE:-25}"
      -e "TRANSITION_RATE=${TRANSITION_RATE:-0}" -e "DURATION=${DURATION:-3m}")

if command -v k6 >/dev/null 2>&1; then
  k6 run "${envs[@]}" --summary-export "$out/$name.json" "$@" tests/experiments/k6/load.js | tee "$out/$name.txt"
else
  docker run --rm -i --network host -u "$(id -u):$(id -g)" -v "$ROOT:/work" -w /work grafana/k6:1.0.0 \
    run "${envs[@]}" --summary-export "$out/$name.json" "$@" tests/experiments/k6/load.js | tee "$out/$name.txt"
fi
