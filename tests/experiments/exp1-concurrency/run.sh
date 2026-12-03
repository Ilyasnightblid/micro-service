#!/usr/bin/env bash
# Experiment 1: concurrent transitions and repeated exchanges (see race.py), report in results/exp1.txt.
set -euo pipefail
. "$(dirname "$0")/../../../scripts/lib.sh"
mkdir -p tests/experiments/results
compose up -d --wait   # two delivery-service replicas race on the assignments
python3 tests/experiments/exp1-concurrency/race.py | tee tests/experiments/results/exp1.txt
